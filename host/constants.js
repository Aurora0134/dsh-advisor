/**
 * Values prompts.js and settlement.js both need.
 *
 * The two modules may not depend on each other, but they share three values: the word the
 * advisor says when it has nothing to add, the line the main model reads in that case, and the
 * length at which advice is cut. Each is worded once, here.
 *
 * This module depends on nothing.
 */

/** What the advisor answers when it has nothing to add; the main model then gets one short line. */
export const NO_CONCERNS = 'NO_CONCERNS';

/** What the main model reads when the advisor stayed silent. */
export const NO_CONCERNS_TEXT =
    'A stronger reviewer model looked at your work so far and has no concerns. Continue.';

/**
 * Advice longer than this is cut. Before the advisor is asked, a review of this size is admitted
 * against the request, so a review rarely costs a call whose answer cannot reach the main model.
 * The advisor is asked to stay under 200 words, about 1.5K characters.
 */
export const MAX_ADVICE_CHARS = 6000;
