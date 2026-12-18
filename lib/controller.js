import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {createSession, isCancelledError} from './transport.js';
import {PROVIDERS, UsageError} from './usageModel.js';
import {fetchCodexUsage} from './providers/codex.js';
import {fetchClaudeUsage} from './providers/claude.js';
import {fetchAntigravityUsage} from './providers/antigravity.js';

const DEFAULT_REFRESH_INTERVAL_SECONDS = 300;
const OPEN_REFRESH_AGE_MS = 2 * 60 * 1000;
const RATE_LIMIT_BASE_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_MS = 30 * 60 * 1000;

const DEFAULT_FETCHERS = {
    codex: fetchCodexUsage,
    claude: fetchClaudeUsage,
    antigravity: fetchAntigravityUsage,
};

const FALLBACK_MESSAGES = {
    'unauthenticated': 'Sign in required',
    'rate-limited': 'Rate limited · retrying later',
    'unavailable': 'Usage data unavailable',
    'error': 'Unable to refresh',
};

function initialState(provider) {
    return {
        id: provider.id,
        name: provider.name,
        state: 'loading',
        windows: [],
        fetchedAt: null,
        error: null,
        errorCode: null,
        refreshing: false,
    };
}

export class UsageController {
    constructor({onChanged = () => {}, fetchers = {}, now = () => Date.now(),
        createSessionFn = createSession,
        getRefreshIntervalSeconds = () => DEFAULT_REFRESH_INTERVAL_SECONDS} = {}) {
        this._onChanged = onChanged;
        this._fetchers = {...DEFAULT_FETCHERS, ...fetchers};
        this._now = now;
        this._getRefreshIntervalSeconds = getRefreshIntervalSeconds;
        this._session = createSessionFn();
        this._states = new Map();
        this._entries = new Map();
        for (const provider of PROVIDERS) {
            this._states.set(provider.id, initialState(provider));
            this._entries.set(provider.id, {
                inFlight: null,
                cancellable: null,
                retryAt: 0,
                backoffLevel: 0,
            });
        }
        this._refreshTimerId = 0;
        this._destroyed = false;
    }

    getStates() {
        return PROVIDERS.map(provider => this._states.get(provider.id));
    }

    getState(id) {
        return this._states.get(id);
    }

    start() {
        if (this._destroyed)
            return Promise.resolve();
        if (!this._refreshTimerId)
            this._scheduleRefresh();
        return this.refreshAll();
    }

    reschedule() {
        if (this._destroyed)
            return;
        this._scheduleRefresh();
    }

    _scheduleRefresh() {
        if (this._refreshTimerId) {
            GLib.source_remove(this._refreshTimerId);
            this._refreshTimerId = 0;
        }
        const seconds = Math.max(
            1, Math.floor(this._getRefreshIntervalSeconds()) ||
            DEFAULT_REFRESH_INTERVAL_SECONDS);
        this._refreshTimerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, seconds, () => {
                if (this._destroyed)
                    return GLib.SOURCE_REMOVE;
                void this.refreshAll();
                return GLib.SOURCE_CONTINUE;
            },
        );
    }

    refreshAll({onlyOlderThanMs = 0} = {}) {
        if (this._destroyed)
            return Promise.resolve();
        const now = this._now();
        const requests = [];
        for (const provider of PROVIDERS) {
            const state = this._states.get(provider.id);
            if (onlyOlderThanMs > 0 && state.fetchedAt !== null &&
                now - state.fetchedAt < onlyOlderThanMs)
                continue;
            requests.push(this._runProvider(provider.id));
        }
        return Promise.allSettled(requests);
    }

    refreshIfStale(maxAgeMs = OPEN_REFRESH_AGE_MS) {
        return this.refreshAll({onlyOlderThanMs: maxAgeMs});
    }

    _notify() {
        if (this._destroyed)
            return;
        try {
            this._onChanged();
        } catch (error) {
            console.error(`[ai-usage] render failed: ${error.message}`);
        }
    }

    _runProvider(id) {
        const entry = this._entries.get(id);
        if (!entry || this._destroyed)
            return Promise.resolve();
        if (entry.inFlight)
            return entry.inFlight;
        if (this._now() < entry.retryAt)
            return Promise.resolve();

        const cancellable = new Gio.Cancellable();
        entry.cancellable = cancellable;
        const previous = this._states.get(id);
        this._states.set(id, {...previous, refreshing: true});
        this._notify();

        entry.inFlight = (async () => {
            try {
                const fetcher = this._fetchers[id];
                if (!fetcher)
                    throw new UsageError('Usage data unavailable', {code: 'unavailable'});
                const windows = await fetcher({
                    session: this._session,
                    cancellable,
                    now: this._now(),
                });
                if (this._destroyed)
                    return;
                if (!Array.isArray(windows) || windows.length === 0)
                    throw new UsageError('Usage data unavailable', {code: 'unavailable'});

                entry.backoffLevel = 0;
                entry.retryAt = 0;
                this._states.set(id, {
                    ...previous,
                    state: 'ready',
                    windows,
                    fetchedAt: this._now(),
                    error: null,
                    errorCode: null,
                    refreshing: false,
                });
            } catch (error) {
                if (this._destroyed || isCancelledError(error, cancellable))
                    return;
                const code = error instanceof UsageError ? error.code : 'error';
                let message = error instanceof UsageError ? error.message : '';
                if (!message)
                    message = FALLBACK_MESSAGES[code] ?? FALLBACK_MESSAGES.error;

                if (code === 'rate-limited') {
                    entry.backoffLevel += 1;
                    const backoff = Math.min(
                        RATE_LIMIT_MAX_MS,
                        RATE_LIMIT_BASE_MS * 2 ** (entry.backoffLevel - 1),
                    );
                    const delay = error.retryAfterMs > 0 ? error.retryAfterMs : backoff;
                    entry.retryAt = this._now() + delay;
                }

                const clearCache = code === 'unauthenticated';
                const hasCached = !clearCache && previous.windows.length > 0;
                this._states.set(id, {
                    ...previous,
                    state: hasCached ? 'stale' : code,
                    windows: hasCached ? previous.windows : [],
                    fetchedAt: hasCached ? previous.fetchedAt : null,
                    error: message,
                    errorCode: code,
                    refreshing: false,
                });
            } finally {
                entry.inFlight = null;
                entry.cancellable = null;
                this._notify();
            }
        })();
        return entry.inFlight;
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        if (this._refreshTimerId) {
            GLib.source_remove(this._refreshTimerId);
            this._refreshTimerId = 0;
        }
        for (const entry of this._entries.values()) {
            if (entry.cancellable)
                entry.cancellable.cancel();
            entry.cancellable = null;
            entry.inFlight = null;
        }
        this._entries.clear();
        this._states.clear();
        try {
            this._session?.abort?.();
        } catch {
            // Session may already be disposed.
        }
        this._session = null;
    }
}
