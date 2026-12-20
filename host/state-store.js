/**
 * Everything this plugin keeps, backed by its own storage domain.
 *
 * Two independent pieces live here:
 *  - per-session advisor state, keyed by session id: whether the mode is on and which model it
 *    uses (a table, because a host can have many sessions);
 *  - the global trigger preference (`tool` or `proactive`), which the Settings page writes, plus
 *    the defaults a new session starts from (the domain's global slot, because there is one).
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
    // What a session created from now on starts with. The last explicit choice wins: changing a
    // session's model or switch also moves this default, so the next new session opens the way the
    // user last left one. A session's own stored record always beats it.
    let defaults = {
        enabled: false,
        selection: settings.defaultAdvisor ?? null,
    };
    let defaultsDirty = false;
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

    /** Write the global slot; failure leaves the in-memory values in charge. */
    const persistGlobal = async () => {
        const opened = domain;
        if (opened === undefined) return;
        try {
            await opened.global.set({
                mode,
                defaults: { enabled: defaults.enabled, selection: defaults.selection },
                updatedAt: Date.now(),
            });
        } catch (error) {
            logger?.warn?.('advisor: the advisor preferences could not be saved: ' + messageOf(error));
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
            const stored = opened.global.get();
            const storedMode = storedModeOf(stored);
            if (!modeDirty && storedMode !== undefined && storedMode !== mode) {
                mode = storedMode;
                // Wait for the switch, so `ready()` means the stored preference is not merely
                // remembered but already in force. A switch that fails here is logged rather than
                // raised: a stored preference that could not be applied must not cost the store.
                await notifyMode(storedMode).catch((error) => {
                    logger?.warn?.('advisor: the stored trigger mode could not be applied: ' + messageOf(error));
                });
            }
            if (!defaultsDirty) {
                const storedDefaults = storedDefaultsOf(stored, settings);
                if (storedDefaults !== undefined) {
                    defaults = storedDefaults;
                } else {
                    // No default was ever written. The newest session record is the best account of
                    // what the user last chose; without one, the Config default is all there is.
                    defaults = migratedDefaults();
                    defaultsDirty = true;
                }
            }
            // A write that raced the open has not reached the medium yet: land it now, after the
            // read above, so the stored value agrees with the mode this run already runs on. The
            // open is not "ready" until that write has landed.
            if (modeDirty || defaultsDirty) await persistGlobal();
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
     * The stored record for a session, in the shape the rest of this module reads.
     *
     * `choice` is the model the session itself picked: an object when one is chosen, `null` when
     * the user explicitly chose none, and `undefined` when the session never picked one (a record
     * that only carries the mode flag). A record written before the mode existed kept the model's
     * fields at the top level, and is read the same way.
     *
     * @param {object} record one row of the session table
     * @returns {{ enabled: boolean, choice: object|null|undefined }}
     */
    function sessionRecordOf(record) {
        const enabled = record.enabled === true;
        if (Object.hasOwn(record, 'selection')) {
            return { enabled, choice: record.selection === null ? null : normalizeSelection(record.selection) };
        }
        return { enabled, choice: normalizeSelection(record) };
    }

    /**
     * The defaults a session created now should start from, derived from the newest session record.
     *
     * This is the migration path for an installation that predates the global defaults: the last
     * explicit choice is the best available account of what the user wants a new session to open
     * with. With no session record at all, the Config default is the only source.
     *
     * @returns {{ enabled: boolean, selection: object|null }}
     */
    function migratedDefaults() {
        let latest;
        let latestAt = -Infinity;
        for (const record of memory.values()) {
            const at = isRecord(record) && Number.isFinite(record.updatedAt) ? record.updatedAt : 0;
            if (at >= latestAt) {
                latest = record;
                latestAt = at;
            }
        }
        if (latest === undefined) {
            return { enabled: false, selection: settings.defaultAdvisor ?? null };
        }
        const record = sessionRecordOf(latest);
        return {
            enabled: record.enabled,
            selection: record.choice === undefined ? settings.defaultAdvisor ?? null : record.choice,
        };
    }

    const recordOf = (sessionId) => {
        const record = memory.get(sessionId);
        if (record === undefined) return { enabled: false, choice: undefined };
        return sessionRecordOf(record);
    };

    /** The model a record resolves to: its own choice, else the configured default. */
    const resolveChoice = (record) => {
        if (record.choice === null) return null;
        if (record.choice !== undefined) return record.choice;
        return defaults.selection === undefined ? settings.defaultAdvisor ?? null : defaults.selection;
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
            // The last explicit choice is the default a new session starts from. `null` is a
            // choice too: the user said this advisor should have no model.
            defaults = { ...defaults, selection: choice };
            defaultsDirty = true;
            await persistGlobal();
            return choice;
        },
        /** Turn the session's advisor mode on or off, leaving its model untouched. */
        async setEnabled(sessionId, enabled) {
            const previous = memory.get(sessionId);
            const record = { ...(previous === undefined ? {} : previous), enabled: enabled === true, updatedAt: Date.now() };
            await save(sessionId, record);
            defaults = { ...defaults, enabled: record.enabled };
            defaultsDirty = true;
            await persistGlobal();
            return record.enabled;
        },
        /**
         * Give a session created now the defaults this installation currently holds.
         *
         * A session that already has a record keeps it: resuming, clearing or compacting an old
         * session must not rewrite a choice the user made there. The write is synchronous from the
         * caller's point of view once storage is ready, so a newly created session answers its
         * first state read with the inherited values.
         *
         * @param {string} sessionId the newly created session
         * @returns {Promise<boolean>} true when a record was written, false when one existed
         */
        async snapshot(sessionId) {
            await ready;
            if (memory.has(sessionId)) return false;
            const record = {
                enabled: defaults.enabled,
                selection: defaults.selection,
                updatedAt: Date.now(),
            };
            await save(sessionId, record);
            return true;
        },
        /** The defaults a session created now starts from. */
        defaults() {
            return { enabled: defaults.enabled, selection: defaults.selection };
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
            const persisted = persistGlobal();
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
        // Written by versions that know a new session may inherit a switch and a model. Optional
        // so the record an older version wrote still validates; the store migrates it on open.
        defaults: zod.object({
            enabled: zod.boolean(),
            selection: selectionSchema(zod).nullable().optional(),
        }).optional(),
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

/**
 * The defaults a stored global record carries, or undefined when it predates them.
 *
 * @param {unknown} value the stored global record
 * @param {{ defaultAdvisor: object|null }} settings the resolved Config
 * @returns {{ enabled: boolean, selection: object|null } | undefined}
 */
function storedDefaultsOf(value, settings) {
    if (!isRecord(value) || !isRecord(value.defaults)) return undefined;
    const enabled = value.defaults.enabled === true;
    if (value.defaults.selection === null) return { enabled, selection: null };
    const selection = normalizeSelection(value.defaults.selection);
    if (selection !== undefined) return { enabled, selection };
    // A malformed stored selection falls back to the Config default, not to "none": the record
    // says a default exists, and silently clearing it would be a different preference.
    return { enabled, selection: settings.defaultAdvisor ?? null };
}

function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}

function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
