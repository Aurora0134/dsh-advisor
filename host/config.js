/**
 * The plugin's Config, resolved once at startup.
 *
 * Every field has a default, so an empty Config is valid. A field that is present but wrong
 * throws instead of falling back silently: a misspelled or out-of-range setting that did nothing
 * would look like a broken advisor.
 */

/** Fields a Config may carry. Anything else is a typo. */
const CONFIG_KEYS = Object.freeze([
    'mode',
    'reviewEverySteps',
    'timeoutMs',
    'finalDeliveryWaitMs',
    'defaultAdvisor',
    'guidance',
]);

/** Fields a model selection may carry. */
const SELECTION_KEYS = Object.freeze(['provider', 'model', 'effort', 'contextWindow']);

export const DEFAULT_MODE = 'tool';
export const DEFAULT_REVIEW_EVERY_STEPS = 10;
export const DEFAULT_TIMEOUT_MS = 300000;
export const DEFAULT_FINAL_DELIVERY_WAIT_MS = 60000;
export const MIN_REVIEW_EVERY_STEPS = 1;
export const MAX_REVIEW_EVERY_STEPS = 1000;

/**
 * The default guidance is an EMPTY STRING, which means "use the built-in guidance section that
 * prompts.js exports" - not "inject no guidance". The text itself lives in prompts.js alone,
 * because this module may not depend on it; the plugin entry resolves the empty string with
 * `config.guidance || advisorGuidanceSection()`. A second copy of the wording here would drift.
 */
const DEFAULT_GUIDANCE = '';

/**
 * @param {unknown} raw the plugin Config, as the host read it
 * @returns {{ mode: 'tool'|'proactive', reviewEverySteps: number, timeoutMs: number, finalDeliveryWaitMs: number, defaultAdvisor: object|null, guidance: string }}
 */
export function resolveConfig(raw) {
    if (raw === undefined || raw === null) raw = {};
    if (!isRecord(raw)) throw new TypeError('advisor config must be an object');
    for (const key of Object.keys(raw)) {
        if (!CONFIG_KEYS.includes(key)) throw new TypeError('unknown advisor config field: ' + key);
    }
    return {
        mode: parseAdvisorMode(raw.mode),
        reviewEverySteps: integerInRange(raw.reviewEverySteps, {
            name: 'reviewEverySteps',
            fallback: DEFAULT_REVIEW_EVERY_STEPS,
            min: MIN_REVIEW_EVERY_STEPS,
            max: MAX_REVIEW_EVERY_STEPS,
        }),
        timeoutMs: integerInRange(raw.timeoutMs, {
            name: 'timeoutMs',
            fallback: DEFAULT_TIMEOUT_MS,
            min: 1,
            max: Number.MAX_SAFE_INTEGER,
        }),
        finalDeliveryWaitMs: integerInRange(raw.finalDeliveryWaitMs, {
            name: 'finalDeliveryWaitMs',
            fallback: DEFAULT_FINAL_DELIVERY_WAIT_MS,
            min: 1,
            max: Number.MAX_SAFE_INTEGER,
        }),
        defaultAdvisor: resolveDefaultAdvisor(raw.defaultAdvisor),
        guidance: guidanceOf(raw.guidance),
    };
}

/** `tool` lets the agent decide; `proactive` reviews on the runtime's own schedule. */
export function parseAdvisorMode(value) {
    if (value === undefined || value === null) return DEFAULT_MODE;
    if (typeof value !== 'string') throw new TypeError('advisor mode must be a string');
    const mode = value.trim().toLowerCase();
    if (mode === 'tool' || mode === 'proactive') return mode;
    throw new TypeError('advisor mode must be "tool" or "proactive"');
}

/**
 * A model selection, or undefined when it is not one. Provider and model must be non-empty
 * strings; effort and contextWindow are optional strings, and fields this module does not know
 * are dropped rather than carried along.
 *
 * @param {unknown} value
 * @returns {{ provider: string, model: string, effort?: string, contextWindow?: string } | undefined}
 */
export function normalizeSelection(value) {
    if (!isRecord(value)) return undefined;
    const provider = nonEmptyString(value.provider);
    const model = nonEmptyString(value.model);
    if (!provider || !model) return undefined;
    const selection = { provider, model };
    const effort = nonEmptyString(value.effort);
    if (effort) selection.effort = effort;
    const contextWindow = nonEmptyString(value.contextWindow);
    if (contextWindow) selection.contextWindow = contextWindow;
    return selection;
}

function resolveDefaultAdvisor(value) {
    if (value === undefined || value === null) return null;
    if (!isRecord(value)) throw new TypeError('advisor defaultAdvisor must be an object or null');
    for (const key of Object.keys(value)) {
        if (!SELECTION_KEYS.includes(key)) {
            throw new TypeError('unknown advisor defaultAdvisor field: ' + key);
        }
    }
    const selection = normalizeSelection(value);
    if (!selection) {
        throw new TypeError('advisor defaultAdvisor needs a non-empty provider and model');
    }
    return selection;
}

/**
 * Guidance is always a string: a missing, null, non-string or blank value means "use the built-in
 * section", so the caller can rely on `guidance || advisorGuidanceSection()`.
 */
function guidanceOf(value) {
    if (typeof value !== 'string') return DEFAULT_GUIDANCE;
    return value.trim() ? value : DEFAULT_GUIDANCE;
}

function integerInRange(value, spec) {
    if (value === undefined || value === null) return spec.fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < spec.min || value > spec.max) {
        throw new RangeError(
            'advisor ' + spec.name + ' must be an integer between ' + spec.min + ' and ' + spec.max,
        );
    }
    return value;
}

function nonEmptyString(value) {
    if (typeof value !== 'string') return undefined;
    const text = value.trim();
    return text ? text : undefined;
}

function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
