/**
 * Every way an advisor consultation can end, as one value.
 *
 * The advisor is a gain, not a dependency: no failure may block the main model, so nothing here
 * throws and every path converges to a Settlement. The prose lives here because this module is
 * where an outcome becomes text; prompts.js carries the advisor-side wording, and the two stay
 * independent of each other. The few values both need come from constants.js.
 *
 * Settlement: { outcome, text, reason?, usage?, failed }
 */

import { MAX_ADVICE_CHARS, NO_CONCERNS, NO_CONCERNS_TEXT } from './constants.js';

export { MAX_ADVICE_CHARS, NO_CONCERNS, NO_CONCERNS_TEXT } from './constants.js';

export const OUTCOMES = Object.freeze([
    'advice',
    'truncated',
    'no_concerns',
    'timed_out',
    'cancelled',
    'steered',
    'context_overflow',
    'model_unavailable',
    'provider_error',
    'withheld',
    'skipped_same_model',
]);

const ADVICE_CUT_NOTE = '\n[The advice was cut to fit the conversation.]';
const OUTPUT_LIMIT_NOTE = "\n\n[The advice was cut off at the advisor model's output limit.]";
const MAX_REASON_LENGTH = 200;

const TEXTS = Object.freeze({
    timed_out:
        'The advisor did not answer in time, so this consultation was stopped. Continue with your own judgement.',
    cancelled: 'Cancelled.',
    steered:
        'The user sent a new message, so this advisor consultation was interrupted. Read the new message and decide whether to consult the advisor again.',
    context_overflow:
        "The conversation exceeds the advisor model's context window, so no advice was returned this time. Continue with your own judgement.",
    model_unavailable:
        'The advisor model selected for this session is currently unavailable. Continue with your own judgement.',
    withheld: 'The advisor could not answer this request. Continue with your own judgement.',
    skipped_same_model:
        'No advisor was consulted: the advisor model is the same as this session\'s model. Pick a different advisor model to use one.',
});

const PROVIDER_ERROR_FALLBACK = 'The advisor could not answer this request. Continue with your own judgement.';

/** Outcomes the main model can act on. */
const USABLE = Object.freeze(['advice', 'truncated']);

/**
 * A consultation that produced text. Empty advice is a provider failure, not silence.
 *
 * @param {unknown} text
 * @param {{ usage?: object, truncated?: boolean, stopReason?: string }} [opts]
 */
export function settleSuccess(text, opts) {
    try {
        const options = isRecord(opts) ? opts : {};
        const advice = trimText(text);
        const usage = options.usage;
        if (!advice) {
            const reason =
                options.stopReason === 'length'
                    ? 'the advisor model reached its output limit before writing advice'
                    : 'the advisor model returned an empty response';
            return finish('provider_error', providerFailureText(reason), { reason, usage });
        }
        if (isNoConcerns(advice)) return finish('no_concerns', NO_CONCERNS_TEXT, { usage });
        if (options.truncated === true || options.stopReason === 'length') {
            return finish('truncated', advice + OUTPUT_LIMIT_NOTE, { usage });
        }
        if (advice.length > MAX_ADVICE_CHARS) {
            return finish('truncated', advice.slice(0, MAX_ADVICE_CHARS) + ADVICE_CUT_NOTE, { usage });
        }
        return finish('advice', advice, { usage });
    } catch (error) {
        return finish('provider_error', PROVIDER_ERROR_FALLBACK, { reason: shortReason(error) });
    }
}

/**
 * A consultation that failed. The caller says what it knows; what it does not say is read from
 * the error itself.
 *
 * @param {unknown} error
 * @param {{ signal?: object, aborted?: boolean, timedOut?: boolean, reason?: unknown, usage?: object }} [opts]
 */
export function settleError(error, opts) {
    try {
        const options = isRecord(opts) ? opts : {};
        if (options.aborted === true || isAborted(options.signal)) {
            return settleAborted(options.signal?.reason ?? options.reason ?? error);
        }
        if (options.timedOut === true || isTimeout(error)) {
            return finish('timed_out', TEXTS.timed_out, { reason: shortReason(error), usage: options.usage });
        }
        if (isOverflow(error)) {
            return finish('context_overflow', TEXTS.context_overflow, {
                reason: shortReason(error),
                usage: options.usage,
            });
        }
        if (isUnavailable(error)) {
            return finish('model_unavailable', TEXTS.model_unavailable, {
                reason: shortReason(error),
                usage: options.usage,
            });
        }
        if (isWithheld(error)) {
            return finish('withheld', TEXTS.withheld, { reason: shortReason(error), usage: options.usage });
        }
        const reason = shortReason(error);
        return finish('provider_error', providerFailureText(reason), { reason, usage: options.usage });
    } catch {
        return finish('provider_error', PROVIDER_ERROR_FALLBACK);
    }
}

/**
 * A consultation that was stopped rather than failed: a user steer, a cancel, or the call limit.
 * The reason may be an outcome name, an AbortSignal, or an error carrying the abort reason.
 */
export function settleAborted(reason) {
    try {
        const signal = isAbortSignal(reason) ? reason : undefined;
        const cause = signal ? signal.reason : reason;
        if (isSteer(cause) || isSteer(reason)) return finish('steered', TEXTS.steered);
        if (isTimeout(cause) || isTimeout(reason)) {
            return finish('timed_out', TEXTS.timed_out, { reason: shortReason(cause) });
        }
        const named = outcomeName(cause) ?? outcomeName(reason);
        if (named === 'timed_out') return finish('timed_out', TEXTS.timed_out, { reason: shortReason(cause) });
        if (named === 'steered') return finish('steered', TEXTS.steered);
        if (named === 'context_overflow') return finish('context_overflow', TEXTS.context_overflow);
        if (named === 'model_unavailable') return finish('model_unavailable', TEXTS.model_unavailable);
        if (named === 'withheld') return finish('withheld', TEXTS.withheld);
        if (named === 'provider_error') return finish('provider_error', providerFailureText(shortReason(cause)));
        return finish('cancelled', TEXTS.cancelled);
    } catch {
        return finish('cancelled', TEXTS.cancelled);
    }
}

/** Whether the main model can act on this settlement. Never throws, like every export here. */
export function isUsable(settlement) {
    try {
        return USABLE.includes(outcomeOf(settlement));
    } catch {
        return false;
    }
}

/** What the main model reads: the advice itself, or one line that says what happened. */
export function resultTextForModel(settlement) {
    try {
        const outcome = outcomeOf(settlement);
        const text = typeof settlement?.text === 'string' ? settlement.text : '';
        if (text.trim()) return text;
        if (outcome === 'no_concerns') return NO_CONCERNS_TEXT;
        if (outcome === 'skipped_same_model') return TEXTS.skipped_same_model;
        return TEXTS[outcome] ?? PROVIDER_ERROR_FALLBACK;
    } catch {
        return PROVIDER_ERROR_FALLBACK;
    }
}

/**
 * What one row of the conversation shows. `facts` may override the text, the outcome or the
 * failure flag; anything else in it is the caller's own business.
 */
export function rowViewOf(settlement, facts) {
    try {
        const info = isRecord(facts) ? facts : {};
        const outcome = typeof info.outcome === 'string' ? info.outcome : outcomeOf(settlement);
        const fallback = typeof settlement?.text === 'string' ? settlement.text : '';
        const text = typeof info.text === 'string' ? info.text : fallback;
        const failed =
            typeof info.failed === 'boolean'
                ? info.failed
                : typeof settlement?.failed === 'boolean'
                  ? settlement.failed
                  : defaultFailed(outcome);
        return { text: text || TEXTS[outcome] || '', outcome, failed };
    } catch {
        return { text: '', outcome: 'provider_error', failed: true };
    }
}

function finish(outcome, text, extra) {
    const settlement = { outcome, text, failed: defaultFailed(outcome) };
    if (isRecord(extra)) {
        if (typeof extra.reason === 'string' && extra.reason) settlement.reason = extra.reason;
        if (extra.usage !== undefined) settlement.usage = extra.usage;
    }
    return settlement;
}

/** A steer is an expected stop, not a failure: the main model reads the new message next. */
function defaultFailed(outcome) {
    return !(USABLE.includes(outcome) || outcome === 'no_concerns' || outcome === 'steered');
}

function outcomeOf(settlement) {
    const outcome = isRecord(settlement) ? settlement.outcome : undefined;
    return typeof outcome === 'string' && OUTCOMES.includes(outcome) ? outcome : 'provider_error';
}

/** NO_CONCERNS, also wrapped in Markdown emphasis or code marks, or with closing punctuation. */
function isNoConcerns(advice) {
    return advice.replace(/^[*_`\s]+|[*_`.!\s]+$/gu, '') === NO_CONCERNS;
}

function trimText(value) {
    if (typeof value === 'string') return value.trim();
    if (value === undefined || value === null) return '';
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
        return String(value).trim();
    }
    return '';
}

function providerFailureText(reason) {
    return reason
        ? 'The advisor could not answer this request (' + reason + '). Continue with your own judgement.'
        : PROVIDER_ERROR_FALLBACK;
}

/** The first line of a reason, short enough to sit inside a sentence. */
function shortReason(error) {
    const raw = errorText(error);
    const firstLine = raw.split(/\r?\n/u)[0].trim();
    if (!firstLine) return '';
    return firstLine.length > MAX_REASON_LENGTH ? firstLine.slice(0, MAX_REASON_LENGTH - 1) + '…' : firstLine;
}

function errorText(error) {
    if (typeof error === 'string') return error;
    if (error instanceof Error) return error.message || error.name || '';
    if (isRecord(error)) {
        if (typeof error.message === 'string' && error.message) return error.message;
        if (typeof error.name === 'string' && error.name) return error.name;
    }
    return '';
}

function isAborted(signal) {
    return isAbortSignal(signal) && signal.aborted === true;
}

function isAbortSignal(value) {
    return isRecord(value) && typeof value.aborted === 'boolean' && 'reason' in value;
}

/** A user steer, whichever shape the runtime reports it in. */
function isSteer(value) {
    if (value === 'steered') return true;
    if (!isRecord(value)) return false;
    return (
        value.steer === true ||
        value.name === 'ToolSteerInterruption' ||
        value.name === 'SteerInterruption' ||
        value.code === 'steer' ||
        value.kind === 'steer'
    );
}

function isTimeout(value) {
    if (value === 'timed_out') return true;
    if (!isRecord(value) && !(value instanceof Error)) return false;
    const name = typeof value.name === 'string' ? value.name : '';
    const code = typeof value.code === 'string' ? value.code : '';
    if (name === 'TimeoutError' || name === 'AdvisorCallTimeout' || code === 'ETIMEDOUT' || code === 'TIMEOUT') {
        return true;
    }
    if (value.timedOut === true) return true;
    return name === 'AbortError' && /time(d)?\s*out/iu.test(errorText(value));
}

function isOverflow(error) {
    if (!isRecord(error)) return false;
    const code = typeof error.code === 'string' ? error.code : '';
    const name = typeof error.name === 'string' ? error.name : '';
    const text = errorText(error);
    if (
        error.contextOverflow === true ||
        code === 'CONTEXT_OVERFLOW' ||
        code === 'INPUT_TOO_LARGE' ||
        code === 'context_length_exceeded' ||
        name === 'ContextOverflowError'
    ) {
        return true;
    }
    return /context (window|length)/iu.test(text) && /exceed|overflow|too (long|large)/iu.test(text);
}

function isUnavailable(error) {
    if (!isRecord(error)) return false;
    const code = typeof error.code === 'string' ? error.code : '';
    const name = typeof error.name === 'string' ? error.name : '';
    return (
        error.unavailable === true ||
        code === 'MODEL_UNAVAILABLE' ||
        code === 'MODEL_NOT_FOUND' ||
        name === 'ModelUnavailableError'
    );
}

function isWithheld(error) {
    if (!isRecord(error)) return false;
    const code = typeof error.code === 'string' ? error.code : '';
    const name = typeof error.name === 'string' ? error.name : '';
    return error.withheld === true || code === 'CONTENT_REVIEW' || name === 'ContentReviewError';
}

/** The outcome name a reason carries, when it is one of ours. */
function outcomeName(value) {
    if (typeof value === 'string') return OUTCOMES.includes(value) ? value : undefined;
    if (!isRecord(value)) return undefined;
    for (const key of ['outcome', 'reason', 'type']) {
        const candidate = value[key];
        if (typeof candidate === 'string' && OUTCOMES.includes(candidate)) return candidate;
    }
    return undefined;
}

function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
