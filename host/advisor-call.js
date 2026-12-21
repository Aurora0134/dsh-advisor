/**
 * The advisor's own model call: one request to a second model, and one converged outcome.
 *
 * The advisor is a gain, not a dependency. Nothing here throws: a timeout, a cancellation, a
 * provider failure and a malformed answer all become a Settlement from settlement.js, and the
 * caller decides what the main model gets to read. The call is deliberately plain: one system
 * prompt, one user message holding the transcript, no tools, no session write.
 *
 * The transcript itself is built by transcript.js and the wording by prompts.js; this module only
 * carries them across the LLM runtime, which keeps the two halves independently testable.
 */

import { settleAborted, settleError, settleSuccess } from './settlement.js';

/**
 * The timeout used when the caller passes none. Config carries the same default
 * (host/config.js DEFAULT_TIMEOUT_MS); index.js passes the resolved value, so this is only the
 * fallback for a bare caller. It stays a literal here to keep this module dependent on
 * settlement.js alone.
 */
const FALLBACK_TIMEOUT_MS = 300000;

/** Request purpose declared for the advisor's auxiliary model call. */
const ADVISOR_PURPOSE = 'advisor';

/** Resolved when the timeout fires; distinguishable from a real read result. */
const EXPIRED = Object.freeze({ expired: true });

/**
 * Consult the advisor model once and converge whatever happened into a Settlement.
 *
 * @param {{ llm?: object, nowMs?: () => number, logger?: object, timeoutMs?: number }} deps
 *   the LLM runtime plus optional clock, logger and timeout
 * @param {{ provider?: string, model?: string, effort?: string, system?: string, messages?: Array<object>,
 *   sessionId?: string, signal?: AbortSignal, supportsImages?: boolean }} request
 *   the advisor route and the request built from the transcript. `supportsImages` is a prompt
 *   concern and is not read here; the caller uses it when it builds the transcript.
 * @returns {Promise<{ settlement: object, durationMs: number }>} the outcome and its wall time
 */
export async function consultAdvisor(deps, request) {
    const started = nowOf(deps);
    let settlement;
    try {
        settlement = await consult(deps, request);
    } catch (error) {
        // consult() contains its own failures; this is the last line of defence for a runtime
        // that throws from somewhere unexpected, such as a broken `stream` property.
        settlement = settleError(error, { signal: request?.signal });
    }
    const finished = nowOf(deps);
    const durationMs = Number.isFinite(started) && Number.isFinite(finished) ? Math.max(0, finished - started) : 0;
    logOutcome(deps, settlement, durationMs);
    return { settlement, durationMs };
}

/**
 * The advisor route to call, or undefined when this consultation must not happen.
 *
 * Different models is a hard rule: an advisor that is the session's own model has nothing to add
 * and would double the cost of every consultation. The caller turns undefined into the
 * `skipped_same_model` settlement; this function never throws and never calls anything.
 *
 * @param {{ provider?: string, model?: string } | null | undefined} mainSelection
 *   the model the session is using
 * @param {{ provider?: string, model?: string } | null | undefined} advisorSelection
 *   the model selected as the advisor
 * @returns {{ provider: string, model: string } | undefined}
 */
export function resolveAdvisorModel(mainSelection, advisorSelection) {
    const advisor = routeOf(advisorSelection);
    if (advisor === undefined) return undefined;
    const main = routeOf(mainSelection);
    if (main !== undefined && main.provider === advisor.provider && main.model === advisor.model) {
        return undefined;
    }
    return { provider: advisor.provider, model: advisor.model };
}

// --- one consultation ------------------------------------------------------------------------

/**
 * Run the call under a timeout and an external cancellation, and converge the result.
 *
 * @param {object} deps the caller's dependencies
 * @param {object} request the advisor request
 * @returns {Promise<object>} a Settlement
 */
async function consult(deps, request) {
    const llm = deps?.llm;
    if (typeof llm?.stream !== 'function') {
        return settleError(withCode('MODEL_UNAVAILABLE', 'the advisor model is unavailable in this session'), {});
    }
    const settings = normalizeRequest(request);
    if (settings === undefined) {
        return settleError(new TypeError('an advisor consultation needs a provider, a model and at least one message'), {});
    }
    const external = isAbortSignal(request?.signal) ? request.signal : undefined;
    if (external?.aborted === true) return settleAborted(external);

    // The controller is ours: the timeout aborts it, and the caller's signal is forwarded into it
    // so one signal reaches the runtime while the other keeps its own meaning.
    const controller = new AbortController();
    let timer;
    let forward;
    const expiry = new Promise((resolve) => {
        forward = () => {
            resolve({ kind: 'cancelled' });
            controller.abort(external.reason);
        };
        external?.addEventListener?.('abort', forward, { once: true });
        timer = setTimeout(() => {
            resolve(EXPIRED);
            controller.abort();
        }, timeoutOf(deps));
    });

    try {
        let effort = nonEmptyString(request.effort);
        if (effort && typeof llm.resolveModelInfo === 'function') {
            const lookup = async () => {
                try {
                    const info = await llm.resolveModelInfo(settings.provider, settings.model, controller.signal);
                    return info.reasoning?.efforts?.some((level) => level.id === effort);
                } catch {
                    return false;
                }
            };
            const supported = await Promise.race([lookup(), expiry]);
            if (supported === EXPIRED) return settleError(timeoutError(timeoutOf(deps)), { timedOut: true });
            if (external?.aborted) return settleAborted(external);
            if (!supported) effort = undefined;
        }
        const options = Object.freeze({
            provider: settings.provider,
            model: settings.model,
            ...(effort ? { reasoningEffort: effort } : {}),
            system: settings.system,
            messages: Object.freeze([...settings.messages]),
            temperature: 0,
            ...(settings.sessionId === undefined ? {} : { sessionId: settings.sessionId }),
            purpose: ADVISOR_PURPOSE,
            signal: controller.signal,
        });
        const read = readStream(llm.stream(options)).then(
            (result) => ({ kind: 'result', result }),
            (error) => ({ kind: 'failure', error }),
        );
        const raced = await Promise.race([read, expiry]);
        if (raced === EXPIRED) {
            return settleError(timeoutError(timeoutOf(deps)), { timedOut: true });
        }
        if (raced.kind === 'cancelled') return settleAborted(external);
        if (raced.kind === 'failure') return failed(raced.error, external);
        return conclusion(raced.result, external);
    } finally {
        clearTimeout(timer);
        external?.removeEventListener?.('abort', forward);
    }
}

/**
 * Read the chunk stream into text, accounting and the terminal reason.
 *
 * Adapters normalize their own failures into a terminal `error` or `aborted` finish chunk, so a
 * thrown error here means a middleware or consumer failure; either way the caller converges it.
 *
 * @param {AsyncIterable<object>} stream the chunk stream
 * @returns {Promise<{ text: string, usage: object | undefined, reason: object | undefined }>}
 */
async function readStream(stream) {
    const parts = [];
    let usage;
    let reason;
    for await (const chunk of stream) {
        if (!isRecord(chunk)) continue;
        if (chunk.type === 'text-delta') {
            // Reasoning deltas are the advisor's own thinking, not its advice: the main model
            // reads the advice only.
            if (typeof chunk.text === 'string') parts.push(chunk.text);
        } else if (chunk.type === 'usage') {
            if (isRecord(chunk.usage)) usage = chunk.usage;
        } else if (chunk.type === 'finish') {
            if (reason === undefined) reason = chunk.reason;
        }
    }
    return { text: parts.join(''), usage, reason };
}

/**
 * Turn one completed stream into a Settlement.
 *
 * @param {{ text: string, usage?: object, reason?: object }} result the assembled stream
 * @param {AbortSignal | undefined} external the caller's own cancellation signal
 * @returns {object} a Settlement
 */
function conclusion(result, external) {
    if (external?.aborted === true) return settleAborted(external);
    const kind = isRecord(result.reason) ? result.reason.kind : undefined;
    if (kind === 'aborted') return settleAborted(result.reason.failure ?? result.reason);
    if (kind === 'error') return settleError(failureError(result.reason.failure), { usage: result.usage });
    if (kind === 'max-tokens') {
        return settleSuccess(result.text, { usage: result.usage, truncated: true, stopReason: 'length' });
    }
    // `stop`, `tool-calls` and an unknown reason all carry whatever the advisor wrote; an empty
    // answer becomes a provider failure inside settleSuccess, which is the outcome it deserves.
    return settleSuccess(result.text, { usage: result.usage });
}

/**
 * Converge a failure the stream threw rather than reported.
 *
 * @param {unknown} error whatever the runtime threw
 * @param {AbortSignal | undefined} external the caller's own cancellation signal
 * @returns {object} a Settlement
 */
function failed(error, external) {
    if (external?.aborted === true) return settleAborted(external);
    return settleError(error, { signal: external });
}

/**
 * Rebuild an LlmFailure as an Error carrying its code, so settlement.js can tell a context
 * overflow from an unavailable model from an ordinary provider error.
 *
 * @param {unknown} failure the terminal chunk's failure
 * @returns {Error}
 */
function failureError(failure) {
    const code = isRecord(failure) && typeof failure.code === 'string' ? failure.code : '';
    const message =
        isRecord(failure) && typeof failure.message === 'string' && failure.message
            ? failure.message
            : 'the advisor request failed';
    return withCode(code, message);
}

/** An error settlement.js recognizes by name and code. */
function withCode(code, message) {
    const error = new Error(message);
    error.name = 'AdvisorCallError';
    if (code) error.code = code;
    return error;
}

/** The timeout error, named so settlement.js reads it as one even without the flag. */
function timeoutError(timeoutMs) {
    const error = new Error('the advisor did not answer within ' + timeoutMs + ' ms');
    error.name = 'AdvisorCallTimeout';
    error.code = 'ETIMEDOUT';
    return error;
}

// --- request and dependencies ----------------------------------------------------------------

/**
 * The request as this module will use it, or undefined when it cannot make a call.
 *
 * @param {unknown} request the caller's request
 * @returns {{ provider: string, model: string, system: string, messages: Array<object>, sessionId?: string } | undefined}
 */
function normalizeRequest(request) {
    if (!isRecord(request)) return undefined;
    const provider = nonEmptyString(request.provider);
    const model = nonEmptyString(request.model);
    if (!provider || !model) return undefined;
    const messages = Array.isArray(request.messages) ? request.messages.filter(isRecord) : [];
    if (messages.length === 0) return undefined;
    const system = typeof request.system === 'string' ? request.system : '';
    const sessionId = nonEmptyString(request.sessionId);
    return { provider, model, system, messages, ...(sessionId === undefined ? {} : { sessionId }) };
}

/** A provider/model route, trimmed, or undefined when the selection is not one. */
function routeOf(selection) {
    if (!isRecord(selection)) return undefined;
    const provider = nonEmptyString(selection.provider);
    const model = nonEmptyString(selection.model);
    return provider && model ? { provider, model } : undefined;
}

/** The timeout this consultation runs under. */
function timeoutOf(deps) {
    const value = deps?.timeoutMs;
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : FALLBACK_TIMEOUT_MS;
}

/** The caller's clock, so a test can measure a consultation without waiting. */
function nowOf(deps) {
    const now = deps?.nowMs;
    if (typeof now === 'function') {
        try {
            const value = now();
            if (Number.isFinite(value)) return value;
        } catch {
            /* fall through to the wall clock */
        }
    }
    return Date.now();
}

/**
 * Failures are silent for the main flow but not for whoever reads the log: an advisor that keeps
 * timing out looks exactly like an advisor with nothing to say. Expected stops are not warnings.
 */
function logOutcome(deps, settlement, durationMs) {
    try {
        if (!isRecord(settlement) || settlement.failed !== true) return;
        if (settlement.outcome === 'cancelled' || settlement.outcome === 'steered') return;
        const reason = typeof settlement.reason === 'string' && settlement.reason ? ': ' + settlement.reason : '';
        deps?.logger?.warn?.('advisor: consultation ended as ' + String(settlement.outcome) + reason + ' (' + durationMs + ' ms)');
    } catch {
        /* a logger must never change an outcome */
    }
}

function nonEmptyString(value) {
    if (typeof value !== 'string') return undefined;
    const text = value.trim();
    return text ? text : undefined;
}

function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortSignal(value) {
    return isRecord(value) && typeof value.aborted === 'boolean' && 'reason' in value;
}
