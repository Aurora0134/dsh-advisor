/**
 * What the advisor is doing right now, per Session.
 *
 * The review rows report work that has finished; the Session header needs the other half - a
 * consultation is running - and the Host has no event a plugin may publish for it. This book is
 * that half: the runs in progress, read on demand through `advisor/getActivity`.
 *
 * Nothing here is durable. A consultation lasts as long as one model call, so a record that
 * outlives the process would only describe a run that no longer exists.
 *
 * @module dsh-advisor/host/activity
 */

/** One run in progress: what it is, and when it started. */
const entry = (kind, startedAt) => ({ kind, startedAt });

/**
 * Create the book of running consultations.
 *
 * Both kinds share one slot per Session, because the client shows one line: a periodic review
 * takes precedence over an on-demand consultation the main model happens to be running beside it.
 *
 * @returns {object} the book
 */
export function createActivityBook() {
    /** Session id -> { review, consult }, each a run or null. */
    const running = new Map();

    const slotOf = (sessionId) => {
        let slot = running.get(sessionId);
        if (slot === undefined) {
            slot = { review: null, consult: null };
            running.set(sessionId, slot);
        }
        return slot;
    };

    const dropIfIdle = (sessionId, slot) => {
        if (slot.review === null && slot.consult === null) running.delete(sessionId);
    };

    return {
        /**
         * Record that a review started.
         * @param {string} sessionId the Session under review
         * @param {'mid'|'final'} kind which review the run is
         * @param {number} startedAt the instant the model call began
         */
        startReview(sessionId, kind, startedAt) {
            slotOf(sessionId).review = entry(kind, startedAt);
        },

        /**
         * Record that the review is over, however it ended.
         * @param {string} sessionId the Session under review
         */
        endReview(sessionId) {
            const slot = running.get(sessionId);
            if (slot === undefined) return;
            slot.review = null;
            dropIfIdle(sessionId, slot);
        },

        /**
         * Record that an on-demand consultation started.
         * @param {string} sessionId the Session being consulted about
         * @param {number} startedAt the instant the model call began
         */
        startConsult(sessionId, startedAt) {
            slotOf(sessionId).consult = entry('tool', startedAt);
        },

        /**
         * Record that the on-demand consultation is over.
         * @param {string} sessionId the Session being consulted about
         */
        endConsult(sessionId) {
            const slot = running.get(sessionId);
            if (slot === undefined) return;
            slot.consult = null;
            dropIfIdle(sessionId, slot);
        },

        /**
         * The runs in progress for one Session, as the client receives them.
         * @param {string} sessionId the Session to read
         * @returns {{ reviewing: object|null, consulting: object|null }} the runs, each or null
         */
        read(sessionId) {
            const slot = running.get(sessionId);
            if (slot === undefined) return { reviewing: null, consulting: null };
            return {
                reviewing: slot.review === null ? null : { ...slot.review },
                consulting: slot.consult === null ? null : { ...slot.consult },
            };
        },

        /**
         * Whether anything is running for this Session.
         * @param {string} sessionId the Session to read
         * @returns {boolean} true while a run is in progress
         */
        busy(sessionId) {
            const slot = running.get(sessionId);
            return slot !== undefined && (slot.review !== null || slot.consult !== null);
        },
    };
}
