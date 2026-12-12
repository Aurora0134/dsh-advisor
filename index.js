/**
 * The advisor's host half: one extra model that reviews the work and reports back.
 *
 * Registered here:
 *  - an `advisor` tool (tool mode), so the agent can consult a second model on demand;
 *  - a periodic review hook (proactive mode) that consults the same second model every N steps;
 *  - a system prompt section that tells the agent when consulting pays off;
 *  - the session-level advisor choice and the global trigger preference, kept in this plugin's
 *    own storage domain;
 *  - the `advisor` Remote service the client half calls.
 *
 * The trigger mode is a preference, not a startup-only decision: the two mode-dependent halves
 * live in their own Cordis fiber, which is disposed and remounted when the preference changes, so
 * the `advisor` tool and its guidance section appear or disappear without a host restart.
 *
 * The advisor is a gain, never a dependency: every failure is logged and the main flow continues.
 * Nothing in this file writes a Session event - a plugin event type the Session log does not know
 * would make the conversation unopenable - so review outcomes stay in this plugin's memory and
 * reach the client through `listReviews`.
 *
 * @module dsh-advisor
 */

import { createRequire } from 'node:module';
import path from 'node:path';

import { createActivityBook } from './host/activity.js';
import { consultAdvisor, resolveAdvisorModel } from './host/advisor-call.js';
import { parseAdvisorMode, resolveConfig } from './host/config.js';
import {
    advisorGuidanceSection,
    advisorToolDescription,
    finalReviewPrompt,
    midWorkReviewPrompt,
    toolSystemPrompt,
} from './host/prompts.js';
import { resultTextForModel, settleError } from './host/settlement.js';
import { createAdvisorState } from './host/state-store.js';
import { serializeTranscript } from './host/transcript.js';

/** Loader row id and plugin name. */
export const name = 'dsh-advisor';

/** Host services this half needs. */
export const inject = ['llm', 'tools', 'systemPrompt', 'sessions'];

/** Cordis service key, which is also the Remote wire namespace. */
const SERVICE_KEY = 'advisor';

/** Review outcomes kept per session for the client's review rows. */
const MAX_REVIEWS = 20;

/** Sessions whose review bookkeeping stays in memory; older ones are forgotten. */
const MAX_TRACKED_SESSIONS = 200;

/** Where the protocol package keeps its Remote method markers on a prototype. */
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods';

/** The prompt section's order: below the harness's own policy sections, above the tool sections. */
const SECTION_ORDER = 2900;

/** The line the agent reads when no advisor is configured for the session. */
const NO_ADVISOR_TEXT =
    'No advisor model is selected for this session, so there is nothing to consult. Continue with your own judgement.';

/**
 * The abort reason a disposed review half uses for its in-flight consultations. A review that
 * settles for this reason must leave no row behind: the mode that started it is already gone.
 */
const MODE_SWITCH_REASON = 'advisor-mode-switch';

/**
 * Mount the host half.
 *
 * Every registration is independent and contained: a host that does not offer one of them loses
 * that one feature, not the plugin.
 *
 * @param {object} ctx the plugin's Cordis context
 * @param {unknown} config the plugin Config, as the host read it
 */
export function apply(ctx, config) {
    const logger = loggerOf(ctx);

    // A malformed Config must not take the plugin, or the host, down: the defaults apply and the
    // log says so, because silently running a different review cadence is worse than a warning.
    let settings;
    try {
        settings = resolveConfig(config);
    } catch (error) {
        logger?.warn?.('advisor: ignoring the invalid configuration (' + messageOf(error) + '); using the defaults');
        settings = resolveConfig(undefined);
    }

    const state = {
        settings,
        selections: undefined,
        reviews: new Map(),
        reviewedAt: new Map(),
        // What is running right now, for the Client's live status. The review rows report
        // finished work; this is the half a header needs while a call is still out.
        activity: createActivityBook(),
        // sessionId -> { kind, promise }: the consultation in progress, so a second one of the same
        // kind collapses and a pre-delivery review waits instead of being dropped.
        inFlight: new Map(),
    };

    // The two mode-dependent halves are one reloadable unit: a tool plus its guidance section, or
    // the periodic review hook. The plugin object is stable so every mount reuses its runtime; the
    // mode arrives as config, which also keeps the fiber's own registrations clearly separated
    // from the storage and Remote registrations that must survive a switch.
    const modePlugin = {
        name: 'dsh-advisor:mode',
        apply(modeCtx, mode) {
            if (mode === 'proactive') {
                try {
                    registerReviewHook(modeCtx, logger, state);
                } catch (error) {
                    logger?.warn?.('advisor: periodic reviews are unavailable in this session: ' + messageOf(error));
                }
                return;
            }
            try {
                registerTool(modeCtx, logger, state);
            } catch (error) {
                logger?.warn?.('advisor: the advisor tool is unavailable in this session: ' + messageOf(error));
            }
            try {
                registerGuidanceSection(modeCtx, settings);
            } catch (error) {
                logger?.warn?.('advisor: the guidance section could not be added to the system prompt: ' + messageOf(error));
            }
        },
    };

    let modeFiber;
    let requestedMode;
    // The mode whose half is installed right now. `requestedMode` alone cannot answer that: a
    // switch that failed leaves the request standing with nothing mounted, and the retry that
    // follows must be allowed to try again rather than be told it is already done.
    let inForceMode;
    let modeQueue = Promise.resolve();

    /** Mount the half for one mode in its own fiber; a failure costs that half, not the plugin. */
    const mountMode = (mode) => {
        try {
            modeFiber = ctx.plugin(modePlugin, mode);
            return modeFiber;
        } catch (error) {
            modeFiber = undefined;
            logger?.warn?.('advisor: the ' + mode + ' mode could not be mounted: ' + messageOf(error));
            return undefined;
        }
    };

    /**
     * Replace the mode-dependent half with the one for `mode`.
     *
     * Switches serialize on one queue and await the previous fiber's disposal before mounting the
     * next half, so a tool name is never registered twice and a review hook cannot outlive its
     * mode. The returned promise settles after the requested mode is in place (or superseded by a
     * newer request), which lets the Remote write answer only once the switch has taken effect.
     */
    const switchMode = (mode) => {
        if (mode !== 'tool' && mode !== 'proactive') return modeQueue;
        if (mode === requestedMode && inForceMode === mode) return modeQueue;
        requestedMode = mode;
        const run = modeQueue.then(async () => {
            const previous = modeFiber;
            modeFiber = undefined;
            inForceMode = undefined;
            if (previous !== undefined) {
                try {
                    await previous.dispose();
                } catch (error) {
                    logger?.warn?.('advisor: the previous advisor mode could not be released: ' + messageOf(error));
                }
            }
            // A newer request arrived while the old half was unloading; that request owns the
            // next mount, so this one must not mount a stale mode.
            if (requestedMode !== mode) return;
            const mounting = mountMode(mode);
            // Half a plugin is not a switch: say so instead of answering as if the mode were in
            // force, so the caller can leave its control where the user found it.
            if (mounting === undefined) throw new Error('the ' + mode + ' mode could not be mounted');
            try {
                // The fiber is thenable: waiting for it means the answer to the write leaves
                // the new half installed, not merely scheduled.
                await mounting;
            } catch (error) {
                throw new Error('the ' + mode + ' mode did not start cleanly: ' + messageOf(error));
            }
            inForceMode = mode;
        });
        // The queue itself never carries a rejection - one failed switch must not stop the next
        // one - while the caller still receives the failure.
        modeQueue = run.catch((error) => {
            logger?.warn?.('advisor: switching the advisor mode failed: ' + messageOf(error));
        });
        return run;
    };

    state.selections = createAdvisorState({
        ctx,
        logger,
        settings,
        loadModule: loadHostModule,
        onModeChange: switchMode,
    });

    // Start on the Config default. The stored preference, when it differs, arrives from the
    // storage open and switches modes through the same queue, so startup and a live write take
    // exactly one path.
    requestedMode = settings.mode;
    if (mountMode(settings.mode) !== undefined) inForceMode = settings.mode;

    try {
        registerRemoteService(ctx, logger, state);
    } catch (error) {
        logger?.warn?.('advisor: the advisor settings channel is unavailable: ' + messageOf(error));
    }
}

// --- tool mode -------------------------------------------------------------------------------

/**
 * Register the zero-parameter `advisor` tool.
 *
 * The tool forwards a transcript of the session and returns the advice as its result, so the main
 * model reads it in the same step. Every failure becomes text it can act on: a tool that throws
 * would end the step it was called from, which is exactly the dependency this feature must not be.
 *
 * @param {object} ctx the plugin context
 * @param {object} logger the host logger
 * @param {object} state the plugin's mutable state
 */
function registerTool(ctx, logger, state) {
    ctx.tools.register({
        name: SERVICE_KEY,
        description: advisorToolDescription(),
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
            schema: {
                type: 'object',
                properties: { advice: { type: 'string' } },
                required: ['advice'],
                additionalProperties: false,
            },
            render: (_args, value) => [{ type: 'text', text: typeof value?.advice === 'string' ? value.advice : '' }],
        },
        execute: async (_args, exec) => ({ advice: await adviseNow(ctx, logger, state, exec) }),
    });
}

/**
 * One consultation the main model asked for.
 *
 * @param {object} ctx the plugin context
 * @param {object} logger the host logger
 * @param {object} state the plugin's mutable state
 * @param {object} exec the tool execution context
 * @returns {Promise<string>} the advice, or one sentence saying why there is none
 */
async function adviseNow(ctx, logger, state, exec) {
    let sessionId;
    try {
        const agent = exec?.agent;
        if (agent === undefined || agent === null) {
            return resultTextForModel(settleError(new Error('no agent is attached to this call'), {}));
        }
        sessionId = agent.session.id;
        const advisor = state.selections.effective(sessionId);
        if (advisor === undefined) return NO_ADVISOR_TEXT;
        const route = resolveAdvisorModel(mainSelectionOf(agent), advisor);
        if (route === undefined) {
            // Same provider and model: the consultation could only repeat the main model's own view.
            const skipped = { outcome: 'skipped_same_model', text: '', failed: false };
            recordReview(state, sessionId, 'tool', skipped);
            return resultTextForModel(skipped);
        }
        // The header reads this book for its live state; the rows read the outcome afterwards, so
        // the run is recorded whatever way the call ends.
        state.activity.startConsult(sessionId, Date.now());
        let settlement;
        try {
            ({ settlement } = await consultAdvisor(
                { llm: ctx.llm, logger, timeoutMs: state.settings.timeoutMs },
                {
                    provider: route.provider,
                    model: route.model,
                    system: toolSystemPrompt(false),
                    messages: [advisorMessage(transcriptOf(agent.session))],
                    sessionId,
                    signal: exec?.signal,
                    supportsImages: false,
                },
            ));
        } finally {
            state.activity.endConsult(sessionId);
        }
        recordReview(state, sessionId, 'tool', settlement);
        return resultTextForModel(settlement);
    } catch (error) {
        logger?.warn?.('advisor: the consultation failed: ' + messageOf(error));
        const settlement = settleError(error, {});
        if (sessionId !== undefined) recordReview(state, sessionId, 'tool', settlement);
        return resultTextForModel(settlement);
    }
}

/**
 * Add the trigger-point guidance to the system prompt.
 *
 * It is a section rather than part of the tool description because a section reaches a seeded or
 * custom system prompt too, and because "when to call" is not the tool's business.
 *
 * @param {object} ctx the plugin context
 * @param {{ guidance: string }} settings the resolved Config
 */
function registerGuidanceSection(ctx, settings) {
    ctx.systemPrompt.section({
        name: SERVICE_KEY,
        order: SECTION_ORDER,
        text: settings.guidance || advisorGuidanceSection(),
    });
}

// --- proactive mode --------------------------------------------------------------------------

/**
 * Register the periodic review.
 *
 * Two triggers: every N steps of work, and once before the turn delivers its answer. The cadence is
 * derived from the session history, never from a counter in memory - compaction, a restart and a
 * rollback all leave the history intact, so the rhythm survives them with no bookkeeping of its own.
 *
 * The review runs without being awaited: a slow advisor model must not delay the step that
 * triggered it, and the main model is never waiting on the advisor.
 *
 * @param {object} ctx the plugin context
 * @param {object} logger the host logger
 * @param {object} state the plugin's mutable state
 */
function registerReviewHook(ctx, logger, state) {
    // A mode switch disposes this fiber. Aborting first stops a consultation the old mode started
    // instead of leaving a provider call running for a trigger that no longer exists; the disposer
    // itself is owned by the fiber, so releasing the hook and ending its work are one step.
    const life = new AbortController();
    try {
        ctx.effect(() => () => {
            life.abort(MODE_SWITCH_REASON);
        }, 'dsh-advisor: end in-flight reviews with the mode');
    } catch (error) {
        logger?.warn?.('advisor: in-flight reviews cannot be stopped with this mode: ' + messageOf(error));
    }

    ctx.on('agent/pre-step', async (payload, next) => {
        const decision = await next();
        try {
            const agent = payload?.agent;
            if (agent === undefined || agent === null) return decision;
            if (decision?.kind !== 'enter' || payload.signal?.aborted === true || life.signal.aborted) return decision;
            const sessionId = agent.session.id;
            // A step is reviewed only while the mode is on and a model resolves; a session that is
            // on with no model chosen simply has nothing to review with, and is not an error.
            if (state.selections.effective(sessionId) === undefined) return decision;
            const steps = completedToolSteps(agent.session);
            if (steps === 0 || steps % state.settings.reviewEverySteps !== 0) return decision;
            // One step can be proposed more than once - a retry, a re-admitted batch. The history
            // length identifies this point in the work, so one review covers all of them.
            if (state.reviewedAt.get(sessionId) === steps) return decision;
            state.reviewedAt.set(sessionId, steps);
            void review(ctx, logger, state, agent, 'mid', combineAbortSignals(payload.signal, life.signal));
        } catch (error) {
            logger?.warn?.('advisor: the periodic review could not start: ' + messageOf(error));
        }
        return decision;
    });

    // The last look before the answer goes out, when a finding can still change it. The event fires
    // as a turn ends; nothing is awaited and nothing is injected, so delivery is never held up.
    ctx.on('agent/turn-stopping', (payload) => {
        try {
            const agent = payload?.agent;
            if (agent === undefined || agent === null || life.signal.aborted) return;
            const sessionId = agent.session.id;
            if (state.selections.effective(sessionId) === undefined) return;
            if (completedToolSteps(agent.session) === 0) return;
            void review(ctx, logger, state, agent, 'final', combineAbortSignals(payload.signal, life.signal));
        } catch (error) {
            logger?.warn?.('advisor: the pre-delivery review could not start: ' + messageOf(error));
        }
    });
}

/**
 * Consult the advisor about the work so far and keep the outcome for the client.
 *
 * Nothing enters the conversation: this version reports reviews to the client only, so the session
 * log stays exactly what the agent itself produced.
 *
 * @param {object} ctx the plugin context
 * @param {object} logger the host logger
 * @param {object} state the plugin's mutable state
 * @param {object} agent the agent whose work is reviewed
 * @param {'mid'|'final'} kind which review prompt to use
 * @param {{ signal: AbortSignal | undefined, release: Function }} combined the composed signal,
 *   and the way to release what composing it took
 * @returns {Promise<void>}
 */
async function review(ctx, logger, state, agent, kind, combined) {
    const signals = combined ?? { signal: undefined, release: () => {} };
    const sessionId = agent.session.id;
    // The pre-delivery review is the one that must happen: when a periodic review is still running
    // it waits for that call and then reads the finished work. A periodic review is opportunistic,
    // so it stands down while anything else is in flight and never queues up behind it.
    const running = state.inFlight.get(sessionId);
    if (running !== undefined && (kind === 'mid' || running.kind === 'final')) {
        signals.release();
        return;
    }
    const pending = (running === undefined ? Promise.resolve() : running.promise).then(() =>
        runReview(ctx, logger, state, agent, kind, signals.signal));
    const entry = { kind, promise: pending };
    state.inFlight.set(sessionId, entry);
    try {
        await pending;
    } finally {
        if (state.inFlight.get(sessionId) === entry) state.inFlight.delete(sessionId);
        // The call this review composed a signal for is over, so its listeners come off the
        // sources now instead of piling up on the mode's lifetime signal.
        signals.release();
    }
}

/**
 * Consult the advisor once and keep the outcome for the client.
 *
 * @param {object} ctx the plugin context
 * @param {object} logger the host logger
 * @param {object} state the plugin's mutable state
 * @param {object} agent the agent whose work is reviewed
 * @param {'mid'|'final'} kind which review prompt to use
 * @param {AbortSignal | undefined} signal the turn's cancellation signal
 * @returns {Promise<void>}
 */
async function runReview(ctx, logger, state, agent, kind, signal) {
    const sessionId = agent.session.id;
    try {
        // The half that started this review was disposed while the call was queued behind another
        // one: the mode it belonged to is gone, so it leaves neither a provider call nor a row.
        if (disposedByModeSwitch(signal)) return;
        const advisor = state.selections.effective(sessionId);
        if (advisor === undefined) return;
        const route = resolveAdvisorModel(mainSelectionOf(agent), advisor);
        if (route === undefined) {
            recordReview(state, sessionId, kind, { outcome: 'skipped_same_model', text: '', failed: false });
            return;
        }
        // From here to the outcome the header shows this Session as under review. The book is
        // cleared in the finally below, whatever the call settles as.
        state.activity.startReview(sessionId, kind, Date.now());
        let settled;
        try {
            settled = await consultAdvisor(
                { llm: ctx.llm, logger, timeoutMs: state.settings.timeoutMs },
                {
                    provider: route.provider,
                    model: route.model,
                    system: kind === 'final' ? finalReviewPrompt(false) : midWorkReviewPrompt(false),
                    messages: [advisorMessage(transcriptOf(agent.session))],
                    sessionId,
                    signal,
                    supportsImages: false,
                },
            );
        } finally {
            state.activity.endReview(sessionId);
        }
        const { settlement, durationMs } = settled;
        // The switch landed while the advisor was answering; the answer belongs to the mode that
        // was disposed, so it is dropped rather than shown next to a mode that no longer runs it.
        if (disposedByModeSwitch(signal)) return;
        recordReview(state, sessionId, kind, settlement);
        logger?.info?.(
            'advisor: the ' + kind + ' review of session ' + sessionId + ' ended as ' + settlement.outcome + ' (' + durationMs + ' ms)',
        );
    } catch (error) {
        logger?.warn?.('advisor: the review failed: ' + messageOf(error));
    }
}

/**
 * Keep one review outcome for the client, newest last.
 *
 * @param {object} state the plugin's mutable state
 * @param {string} sessionId the reviewed session
 * @param {'mid'|'final'|'tool'} kind which consultation produced it
 * @param {{ outcome: string, text?: string, failed?: boolean }} settlement the outcome
 */
function recordReview(state, sessionId, kind, settlement) {
    const list = state.reviews.get(sessionId) ?? [];
    list.push({
        kind,
        outcome: typeof settlement?.outcome === 'string' ? settlement.outcome : 'provider_error',
        text: typeof settlement?.text === 'string' ? settlement.text : '',
        failed: settlement?.failed === true,
        at: Date.now(),
    });
    while (list.length > MAX_REVIEWS) list.shift();
    state.reviews.set(sessionId, list);
    evictStaleSessions(state);
}

/**
 * Keep the per-session maps bounded on a long-lived host.
 *
 * Every entry is written for one session and read again only while that session works, so the
 * oldest sessions are dropped once there are more than {@link MAX_TRACKED_SESSIONS}. Reviews are
 * also capped per session, so the maps cannot grow with the conversation either.
 *
 * @param {object} state the plugin's mutable state
 */
function evictStaleSessions(state) {
    try {
        while (state.reviews.size > MAX_TRACKED_SESSIONS) {
            const oldest = state.reviews.keys().next();
            if (oldest.done === true) return;
            state.reviews.delete(oldest.value);
            state.reviewedAt.delete(oldest.value);
        }
        while (state.reviewedAt.size > MAX_TRACKED_SESSIONS) {
            const oldest = state.reviewedAt.keys().next();
            if (oldest.done === true) return;
            state.reviewedAt.delete(oldest.value);
        }
    } catch {
        // Trimming is housekeeping: a failure here never affects a review.
    }
}

/**
 * How much real work the session has done, read from its own history.
 *
 * One step is an assistant message that asked for at least one tool: that is the only part of the
 * work the history can count without trusting a process-local number.
 *
 * @param {object} session the session to measure
 * @returns {number} the count
 */
function completedToolSteps(session) {
    let steps = 0;
    try {
        for (const message of session.deriveMessages()) {
            if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
            if (message.content.some((block) => block?.type === 'tool-call')) steps += 1;
        }
    } catch {
        return 0;
    }
    return steps;
}

// --- remote service --------------------------------------------------------------------------

/**
 * Register the `advisor` Remote service the client half calls.
 *
 * The wire namespace equals the service key, so the endpoints are `advisor/getSelection` and so on.
 * The methods are published as a versioned descriptor on the prototype and the instance is bound
 * through `typertRemote`, which is what the gateway's source-mode discovery reads. That discovery
 * parses parameter names out of the source, so every method takes plain identifiers.
 *
 * @param {object} ctx the plugin context
 * @param {object} logger the host logger
 * @param {object} state the plugin's mutable state
 */
function registerRemoteService(ctx, logger, state) {
    const Service = loadCordisService();
    const RemoteError = loadRemoteError();
    const Base = typeof Service === 'function' ? Service : class {};

    class AdvisorService extends Base {
        /** @param {object} context the context that owns this service */
        constructor(context) {
            super(context, SERVICE_KEY);
            this.ctx = context;
            this.name = SERVICE_KEY;
            this.typertRemote = Object.freeze({ service: this, serviceKey: SERVICE_KEY, namespace: SERVICE_KEY });
        }

        /**
         * Whether this session's advisor mode is on, and the model it uses.
         * @param {object} request the session to read
         * @returns {Promise<{ mode: string, enabled: boolean, selection: object | null }>}
         */
        async getSelection(request) {
            const sessionId = sessionIdOf(request);
            requireSessionId(sessionId, RemoteError, 'getSelection');
            return {
                mode: state.selections.mode(),
                enabled: state.selections.enabled(sessionId),
                selection: state.selections.read(sessionId),
            };
        }

        /**
         * The trigger mode every reader sees: the stored preference first, the Config default second.
         *
         * It takes no parameter, which is what the client descriptor declares and what the gateway
         * checks before dispatching.
         * @returns {Promise<{ mode: 'tool'|'proactive' }>}
         */
        async getMode() {
            return { mode: state.selections.mode() };
        }

        /**
         * Replace the global trigger preference and apply it before answering.
         *
         * The answer settles after the mode-dependent half has been replaced, so a client that
         * updates its row from the answer shows the mode the host already runs on.
         * @param {object} request the desired mode
         * @returns {Promise<{ mode: 'tool'|'proactive' }>}
         */
        async setMode(request) {
            if (!isRecord(request) || typeof request.mode !== 'string') {
                throw new RemoteError('gateway/input-invalid', 'setMode requires a mode of "tool" or "proactive".', {
                    endpoint: SERVICE_KEY + '/setMode',
                    field: 'mode',
                });
            }
            let mode;
            try {
                mode = parseAdvisorMode(request.mode);
            } catch (error) {
                throw new RemoteError('gateway/input-invalid', messageOf(error), {
                    endpoint: SERVICE_KEY + '/setMode',
                    field: 'mode',
                });
            }
            return { mode: await state.selections.setMode(mode) };
        }

        /**
         * Replace this session's advisor model; `null` clears it.
         *
         * This never touches the mode: the model row that calls it only exists while the mode is
         * on, and clearing the model leaves the mode on with nothing to review with.
         * @param {object} request the new choice
         * @returns {Promise<{ selection: object | null, enabled: boolean }>}
         */
        async setSelection(request) {
            const sessionId = sessionIdOf(request);
            requireSessionId(sessionId, RemoteError, 'setSelection');
            if (!isRecord(request) || !Object.hasOwn(request, 'selection')) {
                // Absent is not "none": only an explicit null clears the model, so a malformed
                // call cannot silently change what this session uses.
                throw new RemoteError('gateway/input-invalid', 'setSelection requires a selection, which may be null.', {
                    endpoint: SERVICE_KEY + '/setSelection',
                    field: 'selection',
                });
            }
            let selection;
            try {
                selection = await state.selections.write(sessionId, request.selection);
            } catch (error) {
                throw new RemoteError('gateway/input-invalid', messageOf(error), {
                    endpoint: 'advisor/setSelection',
                    field: 'selection',
                });
            }
            // There is no change event to forward - a plugin cannot add one to the host's allowlist -
            // so the new value is the notification and the client updates from it.
            return { selection, enabled: state.selections.enabled(sessionId) };
        }

        /**
         * Turn this session's advisor mode on or off, leaving the chosen model untouched.
         * @param {object} request the desired mode
         * @returns {Promise<{ enabled: boolean }>}
         */
        async setEnabled(request) {
            const sessionId = sessionIdOf(request);
            requireSessionId(sessionId, RemoteError, 'setEnabled');
            if (!isRecord(request) || typeof request.enabled !== 'boolean') {
                throw new RemoteError('gateway/input-invalid', 'setEnabled requires an enabled flag.', {
                    endpoint: SERVICE_KEY + '/setEnabled',
                    field: 'enabled',
                });
            }
            return { enabled: await state.selections.setEnabled(sessionId, request.enabled) };
        }

        /**
         * The reviews this session has received, newest last, for the conversation's review rows.
         * @param {object} request the session to read
         * @returns {Promise<{ reviews: Array<object> }>}
         */
        async listReviews(request) {
            const sessionId = sessionIdOf(request);
            requireSessionId(sessionId, RemoteError, 'listReviews');
            const rows = state.reviews.get(sessionId) ?? [];
            return { reviews: rows.map((row) => ({ ...row })) };
        }

        /**
         * What the advisor is doing in this Session right now.
         *
         * The header asks this while the Session works and stops asking when it does not, so the
         * answer is only ever read for a state that can still change. `lastReviewAt` rides along
         * because the caller re-reads the review list when it moves.
         *
         * `pending` covers the gap the two runs cannot: a pre-delivery review queued behind a
         * periodic one has started nothing yet, and would otherwise look like an idle Session.
         * @param {object} request the Session to read
         * @returns {Promise<{ reviewing: object|null, consulting: object|null, pending: boolean, lastReviewAt: number|null }>}
         */
        async getActivity(request) {
            const sessionId = sessionIdOf(request);
            requireSessionId(sessionId, RemoteError, 'getActivity');
            const current = state.activity.read(sessionId);
            const rows = state.reviews.get(sessionId) ?? [];
            const newest = rows.length === 0 ? undefined : rows[rows.length - 1];
            return {
                reviewing: current.reviewing,
                consulting: current.consulting,
                pending: state.activity.busy(sessionId) || state.inFlight.has(sessionId),
                lastReviewAt: newest !== undefined && Number.isFinite(newest.at) ? newest.at : null,
            };
        }
    }

    markRemoteMethods(AdvisorService.prototype, [
        'getSelection',
        'getMode',
        'setMode',
        'setSelection',
        'setEnabled',
        'listReviews',
        'getActivity',
    ]);
    const service = new AdvisorService(ctx);
    if (typeof Service !== 'function') {
        // Without the Cordis base class registration has to be explicit; discovery is the same
        // either way, because the gateway reads `reflect.props` and `typertRemote`.
        ctx.provide(SERVICE_KEY, service);
    }
}

/** Publish the Remote method markers on a service prototype. */
function markRemoteMethods(prototype, methods) {
    const existing = Object.getOwnPropertyDescriptor(prototype, REMOTE_METHOD_DESCRIPTOR);
    const descriptors = Array.isArray(existing?.value?.methods) ? [...existing.value.methods] : [];
    for (const method of methods) {
        if (descriptors.some((marker) => marker.method === method)) continue;
        descriptors.push(Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) }));
    }
    Object.defineProperty(prototype, REMOTE_METHOD_DESCRIPTOR, {
        configurable: true,
        value: Object.freeze({ version: 1, methods: Object.freeze(descriptors) }),
    });
}

// --- host packages ---------------------------------------------------------------------------

/** Roots that carry the packages shipped with the installation. */
function harnessRoots() {
    const roots = [];
    const fromEnv = typeof process.env.DSH_INSTALL_DIR === 'string' ? process.env.DSH_INSTALL_DIR : '';
    if (fromEnv !== '') roots.push(fromEnv);
    if (typeof process.resourcesPath === 'string' && process.resourcesPath !== '') {
        roots.push(path.join(process.resourcesPath, 'app.asar', 'dsh'));
        roots.push(path.join(process.resourcesPath, 'dsh'));
    }
    return roots;
}

/** Resolve one host package from the installation; undefined when it is not reachable there. */
function loadInstalled(specifier) {
    for (const root of harnessRoots()) {
        try {
            const requireFromInstall = createRequire(path.join(root, 'package.json'));
            const loaded = requireFromInstall(specifier);
            if (loaded !== undefined && loaded !== null) return loaded;
        } catch {
            /* try the next root */
        }
    }
    return undefined;
}

/**
 * Load one host package: as a normal import first, so a plugin installed beside the package finds
 * it, then through the installation anchor for hosts that keep their packages out of reach.
 */
async function loadHostModule(specifier) {
    try {
        return await import(specifier);
    } catch {
        /* fall through to the installation anchor */
    }
    const installed = loadInstalled(specifier);
    if (installed === undefined) throw new Error('cannot resolve ' + specifier);
    return installed;
}

/** Cordis's Service base class, or undefined when this host does not expose it. */
function loadCordisService() {
    const loaded = loadInstalled('@deepseek-ai/cordis')?.Service;
    return typeof loaded === 'function' ? loaded : undefined;
}

/** The protocol's RemoteError, or a local class of the same shape. */
function loadRemoteError() {
    const loaded = loadInstalled('@deepseek-ai/dsh-typert-protocol')?.RemoteError;
    if (typeof loaded === 'function') return loaded;
    return class RemoteError extends Error {
        constructor(code, message, details) {
            super(message);
            this.name = 'RemoteError';
            this.isDSHRemoteError = true;
            this.code = code;
            this.details = details;
        }
    };
}

// --- session reads ---------------------------------------------------------------------------

/** The advisor request's single user message: the transcript, nothing else. */
function advisorMessage(text) {
    return { role: 'user', content: [{ type: 'text', text }] };
}

/** The session as the advisor sees it: one transcript string. */
function transcriptOf(session) {
    return serializeTranscript(
        { messages: transcriptMessagesOf(session), systemPrompt: systemPromptOf(session), canAskUser: false },
        { supportsImages: false },
    ).text;
}

/**
 * The session history in the shape the transcript serializer reads.
 *
 * Session stores tool results under the `tool` role while the transcript expects `toolResult`, and
 * it keeps the tool's name on the call rather than on the result, so names are matched back by call
 * id here: the advisor reads `<tool_result name="read">`, not an anonymous result.
 *
 * @param {object} session the session to read
 * @returns {Array<object>} the messages
 */
function transcriptMessagesOf(session) {
    let derived;
    try {
        derived = session.deriveMessages();
    } catch {
        return [];
    }
    const names = new Map();
    for (const message of derived) {
        if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
        for (const block of message.content) {
            if (block?.type === 'tool-call' && typeof block.id === 'string' && typeof block.name === 'string') {
                names.set(block.id, block.name);
            }
        }
    }
    const messages = [];
    for (const message of derived) {
        const content = Array.isArray(message.content) ? [...message.content] : [];
        if (message.role === 'user') messages.push({ role: 'user', content });
        else if (message.role === 'assistant') messages.push({ role: 'assistant', content });
        else if (message.role === 'tool') {
            const name = names.get(message.toolCallId);
            messages.push({
                role: 'toolResult',
                ...(name === undefined ? {} : { toolName: name }),
                ...(message.isError === true ? { isError: true } : {}),
                content,
            });
        }
    }
    return messages;
}

/** The system prompt the session runs under, as the transcript's reference block. */
function systemPromptOf(session) {
    try {
        const messages = session.deriveMessages();
        for (let index = messages.length - 1; index >= 0; index -= 1) {
            const message = messages[index];
            if (message.role !== 'system' || !Array.isArray(message.content)) continue;
            return message.content
                .filter((block) => block?.type === 'text' && typeof block.text === 'string')
                .map((block) => block.text)
                .join('\n');
        }
    } catch {
        /* an unreadable prompt contributes nothing */
    }
    return '';
}

/**
 * The model this session is working with.
 *
 * The agent's recorded choice wins; the last request's route is the fallback, so a session that
 * never selected anything explicitly still compares against the model it actually uses.
 *
 * @param {object} agent the agent to read
 * @returns {{ provider: string, model: string } | undefined}
 */
function mainSelectionOf(agent) {
    try {
        const current = agent?.model?.current?.();
        if (isRecord(current) && typeof current.provider === 'string' && typeof current.model === 'string') {
            return { provider: current.provider, model: current.model };
        }
    } catch {
        /* fall through to the last request */
    }
    try {
        const context = agent?.session?.requestContext?.();
        if (isRecord(context) && typeof context.provider === 'string' && typeof context.model === 'string') {
            return { provider: context.provider, model: context.model };
        }
    } catch {
        /* no route is known */
    }
    return undefined;
}

// --- small helpers ---------------------------------------------------------------------------

function sessionIdOf(request) {
    return isRecord(request) && typeof request.sessionId === 'string' ? request.sessionId.trim() : '';
}

function requireSessionId(sessionId, RemoteError, method) {
    if (sessionId !== '') return;
    throw new RemoteError('gateway/input-invalid', method + ' requires a sessionId.', {
        endpoint: SERVICE_KEY + '/' + method,
        field: 'sessionId',
    });
}

/**
 * One signal that aborts when either the turn is cancelled or the mode that started the work is
 * disposed. `AbortSignal.any` is the primitive whenever the runtime has it; the manual fallback
 * keeps the same guarantee on a runtime that predates it, and hands back a release function so
 * the listeners it added to the sources do not outlive the call that needed them.
 *
 * @param {AbortSignal | undefined} first the turn's signal
 * @param {AbortSignal} second the mode half's lifetime signal
 * @returns {{ signal: AbortSignal | undefined, release: () => void }} the composed signal, and the
 *   way to take the fallback's listeners off again
 */
function combineAbortSignals(first, second) {
    const nothingToRelease = () => {};
    if (first === undefined || first === null) return { signal: second, release: nothingToRelease };
    if (second === undefined || second === null) return { signal: first, release: nothingToRelease };
    try {
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
            return { signal: AbortSignal.any([first, second]), release: nothingToRelease };
        }
    } catch {
        /* fall through to the manual composition */
    }
    const controller = new AbortController();
    const forward = (source) => {
        if (source.aborted) {
            controller.abort(source.reason);
            return () => {};
        }
        const onAbort = () => controller.abort(source.reason);
        source.addEventListener('abort', onAbort, { once: true });
        return () => source.removeEventListener('abort', onAbort);
    };
    const stops = [forward(first), forward(second)];
    const release = () => {
        for (const stop of stops.splice(0)) stop();
    };
    if (controller.signal.aborted) release();
    else controller.signal.addEventListener('abort', release, { once: true });
    return { signal: controller.signal, release };
}

/** Whether this work was stopped because the mode that started it was replaced. */
function disposedByModeSwitch(signal) {
    return signal?.aborted === true && signal.reason === MODE_SWITCH_REASON;
}

/**
 * A logger whose own failures cannot escape.
 *
 * Every containment path in this file reports through here, so the one thing that must never happen
 * - a broken logger turning a contained advisor failure into a plugin failure - cannot.
 *
 * @param {object} ctx the plugin context
 * @returns {{ info: Function, warn: Function, debug: Function }}
 */
function loggerOf(ctx) {
    let inner;
    try {
        inner = ctx?.logger ?? console;
    } catch {
        inner = console;
    }
    const emit = (level) => (...args) => {
        try {
            const method = inner?.[level];
            if (typeof method === 'function') method.apply(inner, args);
            else if (typeof console?.[level] === 'function') console[level](...args);
        } catch {
            /* a logger that throws reports nothing; it must not become the failure */
        }
    };
    return { info: emit('info'), warn: emit('warn'), debug: emit('debug') };
}

function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}

function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
