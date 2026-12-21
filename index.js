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
 * Review outcomes stay in memory. Only usable advice enters the session as a runtime notice.
 *
 * @module dsh-advisor
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { createActivityBook } from './host/activity.js';
import { consultAdvisor, resolveAdvisorModel } from './host/advisor-call.js';
import { parseAdvisorMode, resolveConfig } from './host/config.js';
import {
    advisorGuidanceSection,
    advisorToolDescription,
    reviewStage,
    reviewSystemPrompt,
    toolSystemPrompt,
    wrapAdvice,
} from './host/prompts.js';
import { resultTextForModel, settleError } from './host/settlement.js';
import { createAdvisorState } from './host/state-store.js';
import { serializeTranscript, serializeTranscriptParts } from './host/transcript.js';

/** Loader row id and plugin name. */
export const name = 'dsh-advisor';

/** Host services this half needs. */
export const inject = ['llm', 'tools', 'systemPrompt', 'sessions', 'agents'];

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
        work: new WeakMap(),
        prepareReview: undefined,
        // What is running right now, for the Client's live status. The review rows report
        // finished work; this is the half a header needs while a call is still out.
        activity: createActivityBook(),
        consultations: new Map(),
        // Only the owning turn may wait for or complete a review.
        inFlight: new Map(),
        // sessionId -> review rows whose advice has not reached the model yet. A mid-work review
        // lands here and the next pre-step puts it into the step's messages.
        pending: new Map(),
        // messageId -> { sessionId, row, inbox? }: advice already handed to the runtime
        // and awaiting a corresponding main-model response.
        deliveries: new Map(),
        // reviewId -> the exact user message built for it, so a pre-step retried before the commit
        // reuses the same identity instead of adding a second copy.
        adviceMessages: new Map(),
        // One wait allowance per turn, even when mid-work advice causes another stop.
        gates: new Map(),
        nextReviewId: 1,
        nextRevision: 1,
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
        onSelectionChange: (sessionId) => invalidateAdvice(state, sessionId),
    });

    // DSH claims its inbox before this hook. A mode change can dispose the review
    // listener in between, so filtering stale claims must outlive either mode.
    ctx.on('agent/pre-step', async (payload, next) => {
        const decision = await next();
        if (decision?.kind !== 'enter' || !payload?.agent) return decision;
        const { agent, turn } = payload;
        const sessionId = agent.session.id;
        const interrupted = payload.signal?.aborted || hasUserMessageInDecision(decision) || hasFreshUserMessage(agent);
        if (interrupted) dropSessionAdvice(state, sessionId);
        if (decision.messages?.some((message) => message?.source?.kind === 'advisor')) {
            const messages = decision.messages.filter((message) => {
                if (message?.source?.kind !== 'advisor') return true;
                const delivery = state.deliveries.get(message.id);
                return delivery?.sessionId === sessionId && delivery.row.turn === turn && delivery.row.delivery === 'delivering';
            });
            return messages.length === decision.messages.length ? decision : { ...decision, messages };
        }
        if (interrupted) return decision;
        return state.prepareReview?.(payload, decision) ?? decision;
    });

    // A committed notice precedes request construction. Only output from the matching
    // assistant attempt confirms that the model responded with this notice in context.
    try {
        ctx.on('session/event', (session, event) => {
            observeSessionEvent(state, session, event);
        });
        ctx.on('agent/assistant-stream', ({ agent, frame }) => {
            observeResponse(state, agent, frame);
        });
    } catch (error) {
        logger?.warn?.('advisor: advice delivery cannot be observed in this host: ' + messageOf(error));
    }

    // An Agent leaving the registry will not read its inbox again. Advice that had not reached
    // the Session by then is never going to, and the row should say so instead of waiting.
    try {
        ctx.on('agent/disposed', ({ agent }) => {
            const sessionId = agent?.session?.id;
            if (typeof sessionId !== 'string' || sessionId === '') return;
            invalidateAdvice(state, sessionId);
            state.gates.delete(sessionId);
        });
    } catch (error) {
        logger?.warn?.('advisor: advice delivery cannot be cleaned up on disposal: ' + messageOf(error));
    }

    // A session created from scratch starts from the last explicit choice. Resuming, clearing or
    // compacting an existing session keeps whatever record that session already has.
    try {
        ctx.on('agent/created', async ({ agent, source }) => {
            if (source !== 'startup') return;
            const header = agent?.session?.header;
            if (header?.origin === 'subagent' || header?.delegationDepth > 0) return;
            const sessionId = agent?.session?.id;
            if (typeof sessionId !== 'string' || sessionId === '') return;
            // Storage is optional. Without the service there is no stored preference to inherit,
            // and waiting for a domain that will never open would hold up every new session.
            let storage;
            try {
                storage = ctx.get?.('storageDomain');
            } catch {
                storage = undefined;
            }
            if (storage === undefined) return;
            try {
                await state.selections.ready();
                await state.selections.snapshot(sessionId);
            } catch (error) {
                logger?.warn?.('advisor: the new session could not inherit the advisor defaults: ' + messageOf(error));
            }
        });
    } catch (error) {
        logger?.warn?.('advisor: new sessions cannot inherit the advisor defaults: ' + messageOf(error));
    }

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
        const calls = state.consultations.get(sessionId) ?? new Set();
        const controller = new AbortController();
        const combined = combineAbortSignals(exec?.signal, controller.signal);
        calls.add(controller);
        state.consultations.set(sessionId, calls);
        state.activity.startConsult(sessionId, Date.now());
        let settlement;
        try {
            ({ settlement } = await consultAdvisor(
                { llm: ctx.llm, logger, timeoutMs: state.settings.timeoutMs },
                {
                    provider: route.provider,
                    model: route.model,
                    effort: advisor.effort,
                    system: toolSystemPrompt(false),
                    messages: [advisorMessage(serializeTranscript(transcriptInput(agent.session)).text)],
                    sessionId,
                    signal: combined.signal,
                    supportsImages: false,
                },
            ));
            if (controller.signal.aborted) settlement = settleError(controller.signal.reason, { signal: controller.signal });
        } finally {
            combined.release();
            calls.delete(controller);
            if (!calls.size) {
                state.consultations.delete(sessionId);
                state.activity.endConsult(sessionId);
            }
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
 * A periodic review runs without being awaited: a slow advisor model must not delay the step that
 * triggered it. The pre-delivery review is the one the main flow waits for, bounded by
 * `finalDeliveryWaitMs`, because its finding can still change the answer that is about to leave.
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
            state.prepareReview = undefined;
            life.abort(MODE_SWITCH_REASON);
            // Advice the old mode had not delivered belongs to a trigger that no longer exists.
            // The rows stay for the panel; their delivery state says they never arrived.
            dropAllAdvice(state);
        }, 'dsh-advisor: end in-flight reviews with the mode');
    } catch (error) {
        logger?.warn?.('advisor: in-flight reviews cannot be stopped with this mode: ' + messageOf(error));
    }

    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
        if (message?.source?.kind !== 'user') return;
        invalidateAdvice(state, agent.session.id, 'steered');
    });

    state.prepareReview = (payload, decision) => {
        try {
            const { agent } = payload;
            const sessionId = agent.session.id;
            // A step is reviewed only while the mode is on and a model resolves; a session that is
            // on with no model chosen simply has nothing to review with, and is not an error.
            if (state.selections.effective(sessionId) === undefined) return decision;
            // Advice that settled since the last step enters this one, before anything new is
            // asked. A delivered batch owns the step: the model should act on it first.
            const withAdvice = deliverPendingAtStep(state, agent, payload.turn, decision);
            if (withAdvice !== decision) return withAdvice;
            const steps = completedToolSteps(agent.session);
            if (steps === 0 || steps % state.settings.reviewEverySteps !== 0) return decision;
            // One step can be proposed more than once - a retry, a re-admitted batch. The history
            // length identifies this point in the work, so one review covers all of them.
            if (state.reviewedAt.get(sessionId) === steps) return decision;
            state.reviewedAt.set(sessionId, steps);
            const sinceSeq = Number.isInteger(agent.session?.seq) ? agent.session.seq : undefined;
            void review(ctx, logger, state, agent, 'mid', combineAbortSignals(payload.signal, life.signal), {
                turn: payload.turn,
                sinceSeq,
            });
        } catch (error) {
            logger?.warn?.('advisor: the periodic review could not start: ' + messageOf(error));
        }
        return decision;
    };

    // The last look before the answer goes out, when a finding can still change it. This is the
    // one place the main flow waits for the advisor; the wait is bounded by finalDeliveryWaitMs.
    ctx.on('agent/turn-stopping', async (payload) => {
        try {
            const agent = payload?.agent;
            if (agent === undefined || agent === null || life.signal.aborted) return;
            const sessionId = agent.session.id;
            if (state.selections.effective(sessionId) === undefined) return;
            if (!hasTurnWork(state, agent.session, payload.turn)) return;
            // New work is already waiting: the turn is not closing, and this is not the last
            // moment. The next stop boundary will review the work that step produces.
            if (hasNextStep(agent) || hasQueuedUserTurn(agent)) return;
            const turn = Number.isInteger(payload.turn) ? payload.turn : undefined;
            let gate = state.gates.get(sessionId);
            if (!gate || gate.turn !== turn) {
                gate = { turn, remaining: state.settings.finalDeliveryWaitMs, reviewed: false };
                state.gates.set(sessionId, gate);
            }
            if (gate.reviewed || gate.remaining <= 0) return;
            const generation = gate.generation;
            const deadline = Date.now() + gate.remaining;
            const combined = combineAbortSignals(payload.signal, life.signal);
            const release = once(combined.release);
            try {
                if (combined.signal?.aborted === true) return;
                // A periodic review already outlived its own step. Give it the same bounded wait:
                // if it produced advice, deliver that first; if it is still running, close the
                // turn without a second, overlapping call.
                let running = state.inFlight.get(sessionId);
                if (running && running.turn !== turn) {
                    cancelReview(state, sessionId);
                    running = undefined;
                }
                if (running !== undefined && running.kind === 'mid') {
                    const waited = await waitFor(
                        running.promise,
                        combined.signal,
                        Math.max(0, deadline - Date.now()),
                    );
                    if (waited !== 'done') {
                        if (state.inFlight.get(sessionId) === running) {
                            cancelReview(state, sessionId, waited === 'timeout' ? 'timed_out' : 'cancelled');
                        }
                        return;
                    }
                }
                // The periodic review may have settled while this hook waited. Delivering its
                // advice is the useful move; the final review can happen when the turn stops
                // again after the model has seen it.
                if (combined.signal?.aborted || state.gates.get(sessionId) !== gate || gate.generation !== generation) return;
                // A human message may have arrived while the periodic review was finishing. It
                // owns the next step now; steering old advice beside it would answer the wrong
                // request. Leave the advice for the next pre-step, which will drop it.
                if (hasNextStep(agent) || hasQueuedUserTurn(agent)) return;
                const remaining = deadline - Date.now();
                if (remaining <= 0) {
                    dropSessionAdvice(state, sessionId);
                    logger?.warn?.('advisor: the pre-delivery review was skipped because the wait ran out');
                    return;
                }
                if (deliverPendingAtGate(state, logger, agent, turn)) return;
                if (hasNextStep(agent)) return;
                gate.reviewed = true;
                const sinceSeq = Number.isInteger(agent.session?.seq) ? agent.session.seq : undefined;
                const result = await review(
                    ctx,
                    logger,
                    state,
                    agent,
                    'final',
                    { signal: combined.signal, release },
                    { turn, timeoutMs: Math.min(state.settings.timeoutMs, remaining) },
                );
                const row = result?.row;
                if (row === undefined || row.delivery !== 'pending') return;
                // A message from the user landed while the advisor was reading. The old advice
                // would answer a request that is no longer the newest one, so it is dropped.
                if (
                    hasNextStep(agent)
                    || hasFreshUserMessage(agent)
                    || hasUserMessageAfter(agent.session, sinceSeq)
                ) {
                    markNotDelivered(state, sessionId, row);
                    return;
                }
                if (state.gates.get(sessionId) !== gate || gate.generation !== generation || Date.now() >= deadline) {
                    markNotDelivered(state, sessionId, row);
                    return;
                }
                // The turn was cancelled while the advisor was reading. Steering now would wake
                // work the user just stopped.
                if (payload.signal?.aborted === true || life.signal.aborted === true) {
                    markNotDelivered(state, sessionId, row);
                    return;
                }
                steerAdvice(state, logger, agent, row);
            } finally {
                gate.remaining = Math.max(0, Math.min(gate.remaining, deadline - Date.now()));
                release();
            }
        } catch (error) {
            logger?.warn?.('advisor: the pre-delivery review could not start: ' + messageOf(error));
        }
    });
}

/**
 * Consult the advisor about the work so far and keep the outcome for the client.
 *
 * @param {object} ctx the plugin context
 * @param {object} logger the host logger
 * @param {object} state the plugin's mutable state
 * @param {object} agent the agent whose work is reviewed
 * @param {'mid'|'final'} kind which review prompt to use
 * @param {{ signal: AbortSignal | undefined, release: Function }} combined the composed signal,
 *   and the way to release what composing it took
 * @param {{ turn?: number, timeoutMs?: number }} [options] the turn being reviewed and the time
 *   this call may take
 * @returns {Promise<{ status: 'completed'|'skipped', row?: object }>} the row when a review ran
 */
async function review(ctx, logger, state, agent, kind, combined, options = {}) {
    const signals = combined ?? { signal: undefined, release: () => {} };
    const sessionId = agent.session.id;
    const running = state.inFlight.get(sessionId);
    if (running && running.turn !== options.turn) cancelReview(state, sessionId);
    if (state.inFlight.has(sessionId)) {
        signals.release();
        return { status: 'skipped' };
    }
    const controller = new AbortController();
    const scoped = combineAbortSignals(signals.signal, controller.signal);
    const pending = Promise.resolve().then(() => {
        if (scoped.signal.aborted) return undefined;
        return runReview(ctx, logger, state, agent, kind, scoped.signal, options);
    });
    const entry = { kind, turn: options.turn, controller, promise: pending };
    state.inFlight.set(sessionId, entry);
    try {
        const row = await pending;
        return { status: 'completed', row };
    } finally {
        if (state.inFlight.get(sessionId) === entry) {
            state.inFlight.delete(sessionId);
            state.activity.endReview(sessionId);
        }
        scoped.release();
        signals.release();
    }
}

function cancelReview(state, sessionId, reason = 'cancelled') {
    const running = state.inFlight.get(sessionId);
    if (!running) return;
    state.inFlight.delete(sessionId);
    state.activity.endReview(sessionId);
    running.controller.abort(reason);
}

function invalidateAdvice(state, sessionId, reason) {
    const gate = state.gates.get(sessionId);
    if (gate) gate.generation = (gate.generation ?? 0) + 1;
    for (const call of state.consultations.get(sessionId) ?? []) call.abort(reason);
    cancelReview(state, sessionId, reason);
    dropSessionAdvice(state, sessionId);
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
 * @param {{ turn?: number, timeoutMs?: number }} [options] the turn being reviewed and the time
 *   this call may take
 * @returns {Promise<object | undefined>} the stored row, when the review ran
 */
async function runReview(ctx, logger, state, agent, kind, signal, options = {}) {
    const sessionId = agent.session.id;
    const turn = options.turn;
    try {
        // The half that started this review was disposed while the call was queued behind another
        // one: the mode it belonged to is gone, so it leaves neither a provider call nor a row.
        if (disposedByModeSwitch(signal)) return;
        const advisor = state.selections.effective(sessionId);
        if (advisor === undefined) return;
        const route = resolveAdvisorModel(mainSelectionOf(agent), advisor);
        if (route === undefined) {
            return recordReview(state, sessionId, kind, { outcome: 'skipped_same_model', text: '', failed: false }, { turn });
        }
        state.activity.startReview(sessionId, kind, Date.now());
        const { settlement, durationMs } = await consultAdvisor(
            { llm: ctx.llm, logger, timeoutMs: options.timeoutMs ?? state.settings.timeoutMs },
            {
                provider: route.provider,
                model: route.model,
                effort: advisor.effort,
                system: reviewSystemPrompt(false),
                messages: reviewMessages(agent.session, kind),
                sessionId,
                signal,
                supportsImages: false,
            },
        );
        // The switch landed while the advisor was answering; the answer belongs to the mode that
        // was disposed, so it is dropped rather than shown next to a mode that no longer runs it.
        if (disposedByModeSwitch(signal) || (signal.aborted && !settlement.failed)) return;
        const row = recordReview(state, sessionId, kind, settlement, { turn });
        if (kind === 'mid' && row?.delivery === 'pending') {
            // Advice belongs to the turn that asked for the review. If the model has moved on, or
            // the user has already sent something newer, delivering it now would answer the wrong
            // moment; the row stays visible with its true delivery state.
            if (
                !isReviewStillCurrent(ctx, agent, turn)
                || hasFreshUserMessage(agent)
                || hasUserMessageAfter(agent.session, options.sinceSeq)
            ) {
                markNotDelivered(state, sessionId, row);
            } else {
                queuePending(state, sessionId, row);
            }
        }
        logger?.info?.(
            'advisor: the ' + kind + ' review of session ' + sessionId + ' ended as ' + settlement.outcome + ' (' + durationMs + ' ms)',
        );
        return row;
    } catch (error) {
        logger?.warn?.('advisor: the review failed: ' + messageOf(error));
        return undefined;
    }
}

/**
 * Keep one review outcome for the client, newest last.
 *
 * @param {object} state the plugin's mutable state
 * @param {string} sessionId the reviewed session
 * @param {'mid'|'final'|'tool'} kind which consultation produced it
 * @param {{ outcome: string, text?: string, failed?: boolean }} settlement the outcome
 * @param {{ turn?: number, delivery?: 'pending'|'not_delivered' }} [options] the turn and the
 *   initial delivery state for advice the main model can act on
 * @returns {object} the stored row
 */
function recordReview(state, sessionId, kind, settlement, options = {}) {
    const list = state.reviews.get(sessionId) ?? [];
    const outcome = typeof settlement?.outcome === 'string' ? settlement.outcome : 'provider_error';
    const row = {
        id: 'review-' + state.nextReviewId++,
        revision: state.nextRevision++,
        kind,
        outcome,
        text: typeof settlement?.text === 'string' ? settlement.text : '',
        failed: settlement?.failed === true,
        at: Date.now(),
    };
    if (Number.isInteger(options.turn)) row.turn = options.turn;
    // A review without advice has nothing to deliver; the panel says why it stayed silent.
    if (kind !== 'tool' && (outcome === 'advice' || outcome === 'truncated')) {
        row.delivery = options.delivery ?? 'pending';
    }
    list.push(row);
    while (list.length > MAX_REVIEWS) list.shift();
    state.reviews.set(sessionId, list);
    evictStaleSessions(state);
    return row;
}

// --- advice delivery -------------------------------------------------------------------------

/**
 * Put a settled mid-work review's advice into this Step.
 *
 * The step claims the returned message exactly as it would claim a steering message, so the
 * message becomes part of the Session log and the model reads it in the request it is about to
 * make. Only one review is admitted per step; if several are waiting, the next step takes the next.
 *
 * @param {object} state the plugin's mutable state
 * @param {object} agent the agent whose step is being prepared
 * @param {number|undefined} turn the current turn
 * @param {object} decision the pre-step decision
 * @returns {object} the decision, with this review's message appended when one was waiting
 */
function deliverPendingAtStep(state, agent, turn, decision) {
    const sessionId = agent.session.id;
    const list = state.pending.get(sessionId);
    if (list === undefined || list.length === 0) return decision;
    prunePending(state, sessionId, turn);
    while (list.length > 0) {
        const row = list[0];
        if (row.delivery === 'delivered' || row.delivery === 'not_delivered') {
            removePendingRow(state, sessionId, row);
            continue;
        }
        const message = messageForRow(state, row);
        // A previous attempt may have reached the Session before this pre-step was retried. The
        // same message id in both places is the proof, so it is released instead of appended again.
        if (messageInSession(agent.session, message.id)) {
            markInContext(state, sessionId, row, Date.now());
            continue;
        }
        if (Array.isArray(decision.messages) && decision.messages.some((existing) => existing?.id === message.id)) {
            return decision;
        }
        state.deliveries.set(message.id, { sessionId, row });
        row.delivery = 'delivering';
        const messages = Array.isArray(decision.messages) ? decision.messages : [];
        return { ...decision, messages: [...messages, message] };
    }
    state.pending.delete(sessionId);
    return decision;
}

/**
 * Hand one waiting advice row to the turn at its stop boundary.
 *
 * Steering makes the runtime re-read its inbox and run another step, which is exactly what a
 * pre-delivery finding is for. The final review is deferred: once this advice has been acted on,
 * the turn stops again and the final gate can look at the result.
 *
 * @param {object} state the plugin's mutable state
 * @param {object} logger the host logger
 * @param {object} agent the agent about to deliver its reply
 * @param {number|undefined} turn the current turn
 * @returns {boolean} true when a row was handled and the gate must stop
 */
function deliverPendingAtGate(state, logger, agent, turn) {
    const sessionId = agent.session.id;
    const list = state.pending.get(sessionId);
    if (list === undefined || list.length === 0) return false;
    prunePending(state, sessionId, turn);
    for (const row of [...list]) {
        if (row.delivery === 'delivering') {
            const message = state.adviceMessages.get(row.id);
            if (message !== undefined && messageInSession(agent.session, message.id)) {
                markInContext(state, sessionId, row, Date.now());
            } else {
                // The step this advice belonged to is gone and the message never landed.
                markNotDelivered(state, sessionId, row);
            }
            continue;
        }
        if (row.delivery !== 'pending') {
            removePendingRow(state, sessionId, row);
            continue;
        }
        if (steerAdvice(state, logger, agent, row)) return true;
    }
    return false;
}

/**
 * Build, once, the user message that carries one review's advice.
 *
 * The message is a normal user-role message with a producer source, not a Session event of a
 * plugin-defined type: the log only accepts event types it knows. `form: 'notice'` and `summary`
 * are what make the Host render it as an expandable context row instead of what looks like a new
 * instruction from the user. The preamble inside says the same thing to the model.
 *
 * @param {object} state the plugin's mutable state
 * @param {object} row the review row
 * @returns {object} the message
 */
function messageForRow(state, row) {
    const existing = state.adviceMessages.get(row.id);
    if (existing !== undefined) return existing;
    const message = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: wrapAdvice(row.text, row.kind) }],
        source: {
            kind: 'advisor',
            form: 'notice',
            summary: oneLine(row.text) || 'Advisor review',
            reviewKind: row.kind,
            reviewId: row.id,
        },
    };
    state.adviceMessages.set(row.id, message);
    return message;
}

/**
 * Steer one review row into the running turn.
 *
 * @param {object} state the plugin's mutable state
 * @param {object} logger the host logger
 * @param {object} agent the agent whose turn is stopping
 * @param {object} row the review row
 * @returns {boolean} true when the runtime accepted the message
 */
function steerAdvice(state, logger, agent, row) {
    if (row.delivery === 'delivered' || row.delivery === 'delivering') return true;
    const sessionId = agent.session.id;
    const message = messageForRow(state, row);
    state.deliveries.set(message.id, { sessionId, row, inbox: agent.inbox });
    row.delivery = 'delivering';
    try {
        if (typeof agent.steer !== 'function') throw new Error('the agent cannot receive steering');
        agent.steer(message);
        return true;
    } catch (error) {
        state.deliveries.delete(message.id);
        markNotDelivered(state, sessionId, row);
        logger?.warn?.('advisor: the advice could not be steered into the turn: ' + messageOf(error));
        return false;
    }
}

/**
 * Read the Session log's delivery facts.
 *
 * @param {object} state the plugin's mutable state
 * @param {object} session the session that committed the event
 * @param {object} event the committed event
 */
function observeSessionEvent(state, session, event) {
    try {
        if (event?.type === 'turn/start' || event?.type === 'tool/call') {
            state.work.set(session, { turn: event.data.turn, usedTool: event.type === 'tool/call' });
            return;
        }
        if (event?.type === 'user/message') {
            const message = event.data;
            const delivery = state.deliveries.get(message?.id);
            if (delivery === undefined || delivery.sessionId !== session.id) return;
            const at = Number.isFinite(event.time) ? event.time : Date.now();
            markInContext(state, session.id, delivery.row, at);
            return;
        }
        if (event?.type === 'turn/end') {
            state.work.delete(session);
            // Anything still on its way at the end of a turn missed the moment it was written for.
            cancelReview(state, session.id);
            dropSessionAdvice(state, session.id);
            state.gates.delete(session.id);
        }
    } catch {
        // Delivery bookkeeping is an observer of the log; it must never disturb the log.
    }
}

function markInContext(state, sessionId, row, at) {
    row.delivery = 'context';
    row.revision = state.nextRevision++;
    row.contextAt = at;
    removePendingRow(state, sessionId, row);
}

function observeResponse(state, agent, frame) {
    if (!frame?.attemptId || !state.deliveries.size) return;
    const { session } = agent;
    for (const [id, delivery] of state.deliveries) {
        const { row, sessionId } = delivery;
        if (sessionId !== session.id || row.delivery !== 'context') continue;
        if (frame.type === 'start') {
            delivery.attempt = (row.turn === undefined || frame.turn === row.turn) && messageInSession(session, id)
                ? frame.attemptId : undefined;
            continue;
        }
        if (delivery.attempt !== frame.attemptId) continue;
        if (frame.type === 'end') delivery.attempt = undefined;
        if (frame.type !== 'chunk') continue;
        const chunk = frame.chunk;
        if (!((chunk?.type === 'text-delta' || chunk?.type === 'reasoning-delta') && chunk.text)
            && chunk?.type !== 'tool-call-delta' && chunk?.type !== 'block-end') continue;
        row.delivery = 'delivered';
        row.revision = state.nextRevision++;
        row.deliveredAt = Number.isFinite(frame.time) ? frame.time : Date.now();
        forgetDelivery(state, row);
        state.adviceMessages.delete(row.id);
    }
}

/** Record one advice row as never delivered. */
function markNotDelivered(state, sessionId, row) {
    if (row.delivery !== 'delivered') row.delivery = row.contextAt === undefined ? 'not_delivered' : 'unconfirmed';
    row.revision = state.nextRevision++;
    removePendingRow(state, sessionId, row);
    forgetDelivery(state, row);
    state.adviceMessages.delete(row.id);
}

/** Release the delivery entry that carries one row, if any. */
function forgetDelivery(state, row) {
    const id = state.adviceMessages.get(row.id)?.id;
    const delivery = state.deliveries.get(id);
    if (delivery === undefined) return;
    state.deliveries.delete(id);
    if (delivery.inbox && row.delivery === 'not_delivered') {
        // Cancellation returns unstarted claims to nextTurn. Removing one writes a new event,
        // which cannot re-enter the session/event callback that is closing this turn.
        queueMicrotask(() => {
            try { delivery.inbox.remove?.(id); } catch { /* the agent may already be detached */ }
        });
    }
}

/** Queue one review row for the next step. */
function queuePending(state, sessionId, row) {
    const list = state.pending.get(sessionId) ?? [];
    if (!list.includes(row)) list.push(row);
    state.pending.set(sessionId, list);
}

/** Remove one row from its session's pending list. */
function removePendingRow(state, sessionId, row) {
    const list = state.pending.get(sessionId);
    if (list === undefined) return;
    const index = list.indexOf(row);
    if (index !== -1) list.splice(index, 1);
    if (list.length === 0) state.pending.delete(sessionId);
}

/** Drop advice rows that belong to an older turn; they cannot be delivered now. */
function prunePending(state, sessionId, turn) {
    const list = state.pending.get(sessionId);
    if (list === undefined) return;
    if (turn === undefined) return;
    for (const row of [...list]) {
        if (row.turn === undefined || row.turn === turn) continue;
        markNotDelivered(state, sessionId, row);
    }
}

/** Drop everything still waiting for one Session, keeping the rows as not delivered. */
function dropSessionAdvice(state, sessionId) {
    const list = state.pending.get(sessionId) ?? [];
    for (const row of [...list]) markNotDelivered(state, sessionId, row);
    state.pending.delete(sessionId);
    for (const delivery of state.deliveries.values()) {
        if (delivery.sessionId !== sessionId) continue;
        markNotDelivered(state, sessionId, delivery.row);
    }
}

/** Drop every Session's waiting advice, for a mode switch that ends the trigger itself. */
function dropAllAdvice(state) {
    const sessions = new Set(state.pending.keys());
    for (const delivery of state.deliveries.values()) sessions.add(delivery.sessionId);
    for (const sessionId of sessions) dropSessionAdvice(state, sessionId);
}

/** Whether a turn has work waiting that the stop boundary must not step over. */
function hasNextStep(agent) {
    try {
        return Array.isArray(agent.inbox?.nextStep) && agent.inbox.nextStep.length > 0;
    } catch {
        return false;
    }
}

function hasQueuedUserTurn(agent) {
    return agent.inbox?.nextTurn?.some((message) => message?.source?.kind === 'user') === true;
}

/** Whether a human message is waiting for the next step or its own turn. */
function hasFreshUserMessage(agent) {
    try {
        return hasQueuedUserTurn(agent) || (Array.isArray(agent.inbox?.nextStep)
            && agent.inbox.nextStep.some((message) => message?.source?.kind === 'user'));
    } catch {
        return false;
    }
}

/** Whether a human message is entering the step being prepared. */
function hasUserMessageInDecision(decision) {
    return Array.isArray(decision?.messages)
        && decision.messages.some((message) => message?.source?.kind === 'user');
}

/**
 * Whether a human message reached the Session after the instant a review started.
 *
 * A review is written against the transcript at one point. A user message that arrives while the
 * advisor is reading changes the request, so the answer no longer describes the newest work.
 *
 * @param {object} session the reviewed Session
 * @param {number|undefined} sinceSeq the Session length when the review started
 * @returns {boolean} true when a newer human message exists
 */
function hasUserMessageAfter(session, sinceSeq) {
    if (!Number.isInteger(sinceSeq)) return false;
    try {
        const end = Number.isInteger(session.seq) ? session.seq : sinceSeq;
        for (let index = sinceSeq; index < end; index += 1) {
            const event = session.eventAt(index);
            if (event?.type === 'user/message' && event.data?.source?.kind === 'user') return true;
        }
    } catch {
        /* an unreadable log cannot prove a message arrived */
    }
    return false;
}

/** Whether one of this Session's advice messages is on its way to the model. */
function hasOutstandingDelivery(state, sessionId) {
    for (const delivery of state.deliveries.values()) {
        if (delivery.sessionId === sessionId) return true;
    }
    return false;
}

/** Whether a message with this id is already part of the Session log. */
function messageInSession(session, messageId) {
    try {
        return session.deriveMessages().some((message) => message?.id === messageId);
    } catch {
        return false;
    }
}

/** The turn the agent is on now, or undefined when this host does not expose the boundary. */
function currentTurnOf(ctx, agent) {
    try {
        const boundary = ctx?.agents?.turnBoundaryOf?.(agent.session);
        if (Number.isInteger(boundary?.lastTurn)) return boundary.lastTurn;
    } catch {
        /* the host may not expose the agent service to this half */
    }
    return undefined;
}

/** Whether a review still belongs to the running turn. */
function isReviewStillCurrent(ctx, agent, turn) {
    if (agent?.status === 'idle') return false;
    if (turn === undefined) return true;
    const current = currentTurnOf(ctx, agent);
    return current === undefined || current === turn;
}

/**
 * The first meaningful line of a text, short enough for a context row's summary.
 * @param {string} text the advice
 * @returns {string} the line, or an empty string
 */
function oneLine(text) {
    if (typeof text !== 'string') return '';
    for (const line of text.split('\n')) {
        const trimmed = line.replace(/[*_`#>]/gu, '').trim();
        if (trimmed !== '') return trimmed.length > 160 ? trimmed.slice(0, 159) + '…' : trimmed;
    }
    return '';
}

/**
 * Wait for a promise, the turn's cancellation, or a deadline.
 * @param {Promise<unknown>} promise the work to wait for
 * @param {AbortSignal | undefined} signal the turn's signal
 * @param {number} timeoutMs the longest wait
 * @returns {Promise<'done'|'timeout'|'aborted'>} which of the three ended the wait
 */
function waitFor(promise, signal, timeoutMs) {
    if (signal?.aborted === true) return Promise.resolve('aborted');
    return new Promise((resolve) => {
        let settled = false;
        let timer;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener?.('abort', onAbort);
            resolve(value);
        };
        const onAbort = () => finish('aborted');
        signal?.addEventListener?.('abort', onAbort, { once: true });
        timer = setTimeout(() => finish('timeout'), Math.max(0, timeoutMs));
        if (typeof timer.unref === 'function') timer.unref();
        promise.then(() => finish('done'), () => finish('done'));
        if (timeoutMs <= 0) finish('timeout');
    });
}

/** A function that runs at most once, for composed-signal releases shared by two finally blocks. */
function once(fn) {
    let called = false;
    return () => {
        if (called) return;
        called = true;
        fn();
    };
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
            dropSessionAdvice(state, oldest.value);
            state.reviews.delete(oldest.value);
            state.reviewedAt.delete(oldest.value);
            state.gates.delete(oldest.value);
        }
        while (state.reviewedAt.size > MAX_TRACKED_SESSIONS) {
            const oldest = state.reviewedAt.keys().next();
            if (oldest.done === true) return;
            state.reviewedAt.delete(oldest.value);
            state.gates.delete(oldest.value);
        }
    } catch {
        // Trimming is housekeeping: a failure here never affects a review.
    }
}

function hasTurnWork(state, session, turn) {
    const work = state.work.get(session);
    if (work && work.turn === turn) return work.usedTool;
    // A plugin loaded mid-turn may have missed the start and tool events.
    if (Number.isInteger(turn) && session.seq > 0 && typeof session.eventAt === 'function') {
        for (let i = session.seq - 1; i >= 0; i--) {
            const event = session.eventAt(i);
            if (event?.type === 'tool/call' && event.data.turn === turn) return true;
            if (event?.type === 'turn/start' || event?.type === 'turn/end') return false;
        }
    }
    return completedToolSteps(session) > 0;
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
         * periodic one, or advice waiting for the next step, has started nothing yet and would
         * otherwise look like an idle Session.
         * @param {object} request the Session to read
         * @returns {Promise<{ reviewing: object|null, consulting: object|null, pending: boolean, reviewRevision: number, lastReviewAt: number|null, lastDeliveryAt: number|null }>}
         */
        async getActivity(request) {
            const sessionId = sessionIdOf(request);
            requireSessionId(sessionId, RemoteError, 'getActivity');
            const current = state.activity.read(sessionId);
            const rows = state.reviews.get(sessionId) ?? [];
            const newest = rows.length === 0 ? undefined : rows[rows.length - 1];
            let lastDeliveryAt = null;
            let reviewRevision = 0;
            for (const row of rows) {
                reviewRevision = Math.max(reviewRevision, row.revision);
                if (!Number.isFinite(row.deliveredAt)) continue;
                if (lastDeliveryAt === null || row.deliveredAt > lastDeliveryAt) lastDeliveryAt = row.deliveredAt;
            }
            return {
                reviewing: current.reviewing,
                consulting: current.consulting,
                pending: state.activity.busy(sessionId)
                    || state.inFlight.has(sessionId)
                    || state.pending.has(sessionId)
                    || hasOutstandingDelivery(state, sessionId),
                reviewRevision,
                lastReviewAt: newest !== undefined && Number.isFinite(newest.at) ? newest.at : null,
                lastDeliveryAt,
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

/** All transcript parts remain quoted user content, including the agent's own output. */
function advisorMessage(text) {
    return { role: 'user', content: [{ type: 'text', text }] };
}

function reviewMessages(session, kind) {
    const { parts } = serializeTranscriptParts(transcriptInput(session));
    parts[parts.length - 1] += '\n\n' + reviewStage(kind);
    return parts.map(advisorMessage);
}

function transcriptInput(session) {
    return { messages: transcriptMessagesOf(session), systemPrompt: systemPromptOf(session), canAskUser: false };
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
