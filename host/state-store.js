/**
 * Everything this plugin keeps, backed by its own storage domain.
 *
 * Two independent pieces live here:
 *  - per-session advisor state, keyed by session id: whether the mode is on and which model it
 *    uses (a table, because a host can have many sessions);
 *  - the global trigger preference (`tool` or `proactive`), which the Settings page writes
 *    (the domain's global slot, because there is exactly one).
 *
 * Reads are synchronous from an in-memory copy, so neither a step nor a Remote call waits on
 * storage. The durable read happens once, at mount, and takes precedence over the Config default
 * for the trigger mode: the Config value is the preference's default, not its only source.
 *
 * When the domain cannot be opened the in-memory copy stays authoritative for this run and the
 * plugin says once, at warning level, that the state will not survive a restart: losing a
 * preference is acceptable, losing the advisor is not.
 *
 * @module dsh-advisor/host/state-store
 */

import { normalizeSelection } from './config.js';

/** This plugin's storage domain, its session table, and the global preference it keeps. */
const DOMAIN_NAME = 'advisor';
const SELECTION_TABLE = 'selections';

/** The two trigger modes, as the domain schema states them. */
const MODES = Object.freeze(['tool', 'proactive']);

/**
 * Open the plugin's storage domain and return its in-memory face.
 *
 * @param {object} options the store's dependencies
 * @param {object} options.ctx the plugin context, used for storage injection and teardown
 * @param {object} options.logger the host logger
 * @param {{ mode: 'tool'|'proactive', defaultAdvisor: object|null }} options.settings the resolved Config
 * @param {(specifier: string) => Promise<object>|object} options.loadModule loads a host package
 * @param {(mode: 'tool'|'proactive') => Promise<void>|void} [options.onModeChange] called whenever
 *   the effective trigger mode changes after mount (the stored value on open, or a write)
 * @returns {object} the store
 */
export function createAdvisorState({ ctx, logger, settings, loadModule, onModeChange }) {
    const memory = new Map();
    let table;
    let domain;
    let degraded = false;
    // Sessions written while the domain was still opening: their records exist only in memory, so
    // the read that follows must not overwrite them and the medium must receive them afterwards.
    const writtenBeforeOpen = new Set();
    // The effective trigger mode: the stored preference once it is read, the Config default
    // before that. `modeDirty` means a write happened before the domain was open, and that write
    // must not be overwritten by the value the open is about to read.
    let mode = settings.mode;
    let modeDirty = false;
    let settleReady;
    const ready = new Promise((resolve) => {
        settleReady = resolve;
    });

    const degrade = (reason) => {
        if (degraded) return;
        degraded = true;
        logger?.warn?.(
            'advisor: the advisor choice and trigger preference will not be remembered across restarts, because the storage domain could not be opened: ' +
                reason,
        );
    };

    /** Tell the caller the effective mode changed; a failure reaches whoever asked for the switch. */
    const notifyMode = (next) => {
        if (typeof onModeChange !== 'function') return Promise.resolve();
        try {
            return Promise.resolve(onModeChange(next));
        } catch (error) {
            return Promise.reject(error);
        }
    };

    /** Write the effective mode to the domain; failure leaves the in-memory value in charge. */
    const persistMode = async () => {
        const opened = domain;
        if (opened === undefined) return;
        try {
            await opened.global.set({ mode, updatedAt: Date.now() });
        } catch (error) {
            logger?.warn?.('advisor: the trigger mode could not be saved: ' + messageOf(error));
        }
    };

    const open = async (storageCtx) => {
        let storage;
        let zod;
        try {
            storage = await loadModule('@deepseek-ai/dsh-storage-domain');
            const zodModule = await loadModule('zod');
            zod = zodModule.z ?? zodModule.default ?? zodModule;
        } catch (error) {
            degrade('its modules are not reachable (' + messageOf(error) + ')');
            settleReady();
            return;
        }
        try {
            const spec = storage.defineDomain({
                name: DOMAIN_NAME,
                version: 1,
                global: {
                    schema: modeRecordSchema(zod),
                    // The Config value is the default the preference starts from; a write stamps
                    // the stored value over it and is read first on every later open.
                    initial: { mode },
                },
                tables: { [SELECTION_TABLE]: storage.domainTable(selectionRecordSchema(zod)) },
            });
            const opened = await storageCtx.storageDomain.open(spec);
            domain = opened;
            table = opened.table(SELECTION_TABLE);
            for (const [sessionId, record] of table.entries()) {
                if (writtenBeforeOpen.has(sessionId)) continue;
                memory.set(sessionId, record);
            }
            const storedMode = storedModeOf(opened.global.get());
            if (!modeDirty && storedMode !== undefined && storedMode !== mode) {
                mode = storedMode;
                // Wait for the switch, so `ready()` means the stored preference is not merely
                // remembered but already in force. A switch that fails here is logged rather than
                // raised: a stored preference that could not be applied must not cost the store.
                await notifyMode(storedMode).catch((error) => {
                    logger?.warn?.('advisor: the stored trigger mode could not be applied: ' + messageOf(error));
                });
            }
            // A write that raced the open has not reached the medium yet: land it now, after the
            // read above, so the stored value agrees with the mode this run already runs on. The
            // open is not "ready" until that write has landed.
            if (modeDirty) await persistMode();
            // A session toggled while the domain was still opening is only in memory: land it now,
            // after the read above, so the medium agrees with the state this run already shows.
            for (const sessionId of writtenBeforeOpen) {
                const record = memory.get(sessionId);
                if (record === undefined) continue;
                try {
                    await table.put(sessionId, record);
                } catch (error) {
                    logger?.warn?.('advisor: this session\'s advisor state could not be saved: ' + messageOf(error));
                }
            }
            writtenBeforeOpen.clear();
        } catch (error) {
            degrade(messageOf(error));
        } finally {
            settleReady();
        }
    };

    try {
        // Storage is optional at mount time: asking for it this way opens the domain as soon as the
        // host offers it, instead of holding the whole plugin back until it does.
        ctx.inject(['storageDomain'], (storageCtx) => {
            void open(storageCtx).catch((error) => {
                degrade(messageOf(error));
                settleReady();
            });
        });
    } catch (error) {
        degrade(messageOf(error));
        settleReady();
    }

    try {
        ctx.effect(() => () => {
            const closing = domain;
            domain = undefined;
            table = undefined;
            if (closing === undefined) return;
            void closing.close().catch((error) => {
                logger?.warn?.('advisor: releasing the advisor storage domain failed: ' + messageOf(error));
            });
        }, 'dsh-advisor: release the advisor storage domain');
    } catch (error) {
        logger?.warn?.('advisor: the storage domain cannot be released with this plugin: ' + messageOf(error));
    }

    /**
     * The stored record for a session.
     *
     * `choice` is the model the session itself picked: an object when one is chosen, `null` when
     * the user explicitly chose none, and `undefined` when the session never picked one (a record
     * that only carries the mode flag, or no record at all). A record written before the mode
     * existed kept the model's fields at the top level, and is read the same way.
     */
    const recordOf = (sessionId) => {
        const record = memory.get(sessionId);
        if (record === undefined) return { enabled: false, choice: undefined };
        const enabled = record.enabled === true;
        if (Object.hasOwn(record, 'selection')) {
            return { enabled, choice: record.selection === null ? null : normalizeSelection(record.selection) };
        }
        return { enabled, choice: normalizeSelection(record) };
    };

    /** The model a record resolves to: its own choice, else the configured default. */
    const resolveChoice = (record) => {
        if (record.choice === null) return null;
        if (record.choice !== undefined) return record.choice;
        return settings.defaultAdvisor ?? null;
    };

    /** Keep a record in the in-memory copy and, when the domain is open, on disk. */
    const save = async (sessionId, record) => {
        memory.set(sessionId, record);
        if (table === undefined) {
            writtenBeforeOpen.add(sessionId);
            return;
        }
        try {
            await table.put(sessionId, record);
        } catch (error) {
            logger?.warn?.('advisor: this session\'s advisor state could not be saved: ' + messageOf(error));
        }
    };

    return {
        /** Whether the advisor mode is on for this session. */
        enabled(sessionId) {
            return recordOf(sessionId).enabled;
        },
        /** The advisor this session actually uses, or undefined when its mode is off or it has none. */
        effective(sessionId) {
            const record = recordOf(sessionId);
            if (!record.enabled) return undefined;
            return resolveChoice(record) ?? undefined;
        },
        /** The model this session resolves to: its own choice, else the configured default. */
        read(sessionId) {
            return resolveChoice(recordOf(sessionId));
        },
        /**
         * Replace the session's model. The mode flag is left exactly as it was: turning the mode
         * on is the switch's job, and this call only says which model to use while it is on.
         */
        async write(sessionId, selection) {
            const previous = memory.get(sessionId);
            let choice = null;
            if (selection !== null && selection !== undefined) {
                choice = normalizeSelection(selection);
                if (choice === undefined) {
                    throw new TypeError('an advisor selection needs a non-empty provider and model');
                }
            }
            const record = {
                enabled: previous === undefined ? false : previous.enabled === true,
                selection: choice,
                updatedAt: Date.now(),
            };
            await save(sessionId, record);
            return choice;
        },
        /** Turn the session's advisor mode on or off, leaving its model untouched. */
        async setEnabled(sessionId, enabled) {
            const previous = memory.get(sessionId);
            const record = { ...(previous === undefined ? {} : previous), enabled: enabled === true, updatedAt: Date.now() };
            await save(sessionId, record);
            return record.enabled;
        },
        /** The trigger mode every reader sees: the stored preference first, the Config default second. */
        mode() {
            return mode;
        },
        /**
         * Store a new trigger mode and let the caller apply it.
         *
         * The in-memory value moves first, so a read that lands between the write and the switch
         * already sees the new preference. The returned promise settles after the durable write
         * and the mode change both finish; a storage failure is logged, not thrown, because the
         * runtime mode still changed and losing the preference across a restart is the accepted
         * degradation.
         */
        async setMode(next) {
            if (storedModeOf({ mode: next }) === undefined) {
                throw new TypeError('the advisor mode must be "tool" or "proactive"');
            }
            modeDirty = true;
            const changed = next !== mode;
            mode = next;
            const persisted = persistMode();
            const applied = changed ? notifyMode(next) : Promise.resolve();
            await Promise.all([persisted, applied]);
            return mode;
        },
        /** Resolves once the one storage open attempt has settled, whether it succeeded or degraded. */
        ready() {
            return ready;
        },
    };
}

/**
 * The zod schema of the stored global preference.
 *
 * The global slot has no null sentinel, so the whole record is required; `updatedAt` is only for
 * diagnostics and old records without it stay valid.
 */
function modeRecordSchema(zod) {
    return zod.object({
        mode: zod.enum(MODES),
        updatedAt: zod.number().optional(),
    });
}

/**
 * The zod schema of one stored advisor record.
 *
 * The nested `selection` is the current shape; the flat model fields stay in the schema so a
 * record written before the mode existed still validates, and unknown keys are preserved rather
 * than stripped by a stricter object.
 */
function selectionRecordSchema(zod) {
    return zod.object({
        enabled: zod.boolean(),
        selection: selectionSchema(zod).nullable().optional(),
        provider: zod.string().min(1).optional(),
        model: zod.string().min(1).optional(),
        effort: zod.string().min(1).optional(),
        contextWindow: zod.string().min(1).optional(),
        updatedAt: zod.number().optional(),
    });
}

/** The zod schema of one stored model choice. */
function selectionSchema(zod) {
    return zod.object({
        provider: zod.string().min(1),
        model: zod.string().min(1),
        effort: zod.string().min(1).optional(),
        contextWindow: zod.string().min(1).optional(),
    });
}

/** The trigger mode a stored record carries, or undefined when it carries none this module knows. */
function storedModeOf(value) {
    if (!isRecord(value)) return undefined;
    return value.mode === 'tool' || value.mode === 'proactive' ? value.mode : undefined;
}

function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}

function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
