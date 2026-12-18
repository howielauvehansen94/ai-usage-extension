// Pure usage-data shaping and display helpers. Keep this module free of GI and
// Shell imports so it can run under plain `gjs -m tests/run.js`.

export const PROVIDERS = Object.freeze([
    Object.freeze({id: 'codex', name: 'Codex', short: 'CX'}),
    Object.freeze({id: 'claude', name: 'Claude Code', short: 'CL'}),
    Object.freeze({id: 'antigravity', name: 'Antigravity', short: 'AG'}),
]);

export const FIVE_HOUR_SECONDS = 5 * 60 * 60;
export const SEVEN_DAY_SECONDS = 7 * 24 * 60 * 60;

export class UsageError extends Error {
    constructor(message, {code = 'error', retryAfterMs = 0} = {}) {
        super(message);
        this.name = 'UsageError';
        this.code = code;
        this.retryAfterMs = Number.isFinite(retryAfterMs) && retryAfterMs > 0
            ? retryAfterMs : 0;
    }
}

export class UsageParseError extends Error {
    constructor(message = 'Usage data unavailable') {
        super(message);
        this.name = 'UsageParseError';
    }
}

function finiteNumber(value) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean')
        return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function parseResetAt(value) {
    if (typeof value === 'number') {
        if (!Number.isFinite(value) || value <= 0)
            return null;
        return value < 1e11 ? value * 1000 : value;
    }
    if (typeof value !== 'string')
        return null;

    const trimmed = value.trim();
    if (!trimmed)
        return null;

    if (/^\d+(?:\.\d+)?$/.test(trimmed))
        return parseResetAt(Number(trimmed));

    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
}

export function formatWindowLabel(seconds, fallback = 'Usage') {
    if (!Number.isFinite(seconds) || seconds <= 0)
        return fallback;
    if (seconds % 86400 === 0) {
        const days = seconds / 86400;
        return `${days} ${days === 1 ? 'day' : 'days'}`;
    }
    if (seconds % 3600 === 0) {
        const hours = seconds / 3600;
        return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
    }
    if (seconds % 60 === 0) {
        const minutes = seconds / 60;
        return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
    }
    return `${Math.round(seconds)} seconds`;
}

function kindForDuration(seconds, fallback = 'other') {
    if (!Number.isFinite(seconds) || seconds <= 0)
        return fallback;
    if (seconds <= 6 * 3600)
        return 'session';
    if (seconds >= 6 * 86400)
        return 'weekly';
    return fallback;
}

function orderForKind(kind) {
    return {session: 0, weekly: 1, scoped: 2, other: 3}[kind] ?? 3;
}

function makeWindow({key, group = null, label, kind = 'other', usedPercent,
    durationSeconds = null, resetAt = null}) {
    const percent = finiteNumber(usedPercent);
    if (percent === null)
        return null;
    const duration = finiteNumber(durationSeconds);
    const durationValue = duration !== null && duration > 0 ? duration : null;
    return {
        key: String(key),
        group: group ? String(group) : null,
        label: label || formatWindowLabel(durationValue),
        kind,
        usedPercent: percent,
        durationSeconds: durationValue,
        resetAt: Number.isFinite(resetAt) && resetAt > 0 ? resetAt : null,
    };
}

function sortWindows(windows) {
    return windows.sort((a, b) => orderForKind(a.kind) - orderForKind(b.kind));
}

function dedupeWindows(windows) {
    const seen = new Map();
    return windows.filter(Boolean).map(window => {
        const count = seen.get(window.key) ?? 0;
        seen.set(window.key, count + 1);
        return count === 0 ? window : {...window, key: `${window.key}#${count + 1}`};
    });
}

export function parseCodexUsage(payload, {now = Date.now()} = {}) {
    const rateLimit = payload?.rate_limit;
    const windows = [];

    const addWindow = (raw, key, fallbackKind, fallbackLabel) => {
        if (!raw || typeof raw !== 'object')
            return;
        const used = finiteNumber(raw.used_percent ?? raw.utilization ?? raw.percent);
        if (used === null)
            return;
        const duration = finiteNumber(
            raw.limit_window_seconds ?? raw.window_seconds ?? raw.duration_seconds,
        );
        const durationSeconds = duration !== null && duration > 0 ? duration : null;
        let resetAt = parseResetAt(raw.reset_at);
        if (resetAt === null) {
            const after = finiteNumber(raw.reset_after_seconds);
            if (after !== null && after >= 0)
                resetAt = now + after * 1000;
        }
        const kind = durationSeconds !== null
            ? kindForDuration(durationSeconds, fallbackKind) : fallbackKind;
        const window = makeWindow({
            key,
            label: formatWindowLabel(durationSeconds, fallbackLabel),
            kind,
            usedPercent: used,
            durationSeconds,
            resetAt,
        });
        if (window)
            windows.push(window);
    };

    addWindow(rateLimit?.primary_window, 'codex:primary', 'session', '5 hours');
    addWindow(rateLimit?.secondary_window, 'codex:secondary', 'weekly', '7 days');

    if (windows.length === 0)
        throw new UsageParseError();
    return sortWindows(dedupeWindows(windows));
}

function humanizeModelToken(token) {
    return String(token)
        .split(/[_-]+/)
        .filter(Boolean)
        .map(part => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ');
}

function scopeLabel(value) {
    if (typeof value === 'string')
        return value;
    return value?.display_name ?? value?.name ?? null;
}

function scopeLabels(entry) {
    const model = scopeLabel(entry?.scope?.model);
    const surface = scopeLabel(entry?.scope?.surface);
    return {
        modelLabel: model ? String(model) : null,
        surfaceLabel: surface ? String(surface) : null,
    };
}

export function parseClaudeUsage(payload) {
    const limits = Array.isArray(payload?.limits) ? payload.limits : [];
    const structured = [];

    for (const [index, entry] of limits.entries()) {
        if (!entry || typeof entry !== 'object')
            continue;
        const used = finiteNumber(entry.percent ?? entry.utilization);
        if (used === null)
            continue;

        const kindRaw = typeof entry.kind === 'string' ? entry.kind : '';
        const groupRaw = typeof entry.group === 'string' ? entry.group : '';
        const {modelLabel, surfaceLabel} = scopeLabels(entry);
        const resetAt = parseResetAt(entry.resets_at ?? entry.resetsAt ?? entry.reset_at);

        let kind = 'other';
        let durationSeconds = null;
        let label = humanizeModelToken(kindRaw || groupRaw || 'Usage');
        let group = null;

        if (kindRaw === 'session' || groupRaw === 'session') {
            kind = 'session';
            durationSeconds = FIVE_HOUR_SECONDS;
            label = '5 hours';
        } else if (kindRaw === 'weekly_scoped' ||
            (kindRaw.startsWith('weekly') && (modelLabel || surfaceLabel))) {
            kind = 'scoped';
            durationSeconds = SEVEN_DAY_SECONDS;
            label = '7 days';
            group = modelLabel ?? surfaceLabel;
        } else if (kindRaw === 'weekly_all' || kindRaw === 'weekly' || groupRaw === 'weekly') {
            kind = 'weekly';
            durationSeconds = SEVEN_DAY_SECONDS;
            label = '7 days';
        } else {
            const duration = finiteNumber(entry.window_seconds);
            durationSeconds = duration !== null && duration > 0 ? duration : null;
            kind = kindForDuration(durationSeconds, 'other');
            label = formatWindowLabel(durationSeconds, label);
        }

        const scopeKey = modelLabel ?? surfaceLabel ?? index;
        const window = makeWindow({
            key: `claude:${kindRaw || groupRaw || 'limit'}:${scopeKey}`,
            group,
            label,
            kind,
            usedPercent: used,
            durationSeconds,
            resetAt,
        });
        if (window)
            structured.push(window);
    }

    if (structured.length > 0)
        return sortWindows(dedupeWindows(structured));

    const legacy = [];
    const addLegacy = (key, kind, durationSeconds, group = null) => {
        const raw = payload?.[key];
        if (!raw || typeof raw !== 'object')
            return;
        const used = finiteNumber(raw.utilization ?? raw.percent);
        if (used === null)
            return;
        const window = makeWindow({
            key: `claude:legacy:${key}`,
            group,
            label: formatWindowLabel(durationSeconds),
            kind,
            usedPercent: used,
            durationSeconds,
            resetAt: parseResetAt(raw.resets_at ?? raw.resetsAt ?? raw.reset_at),
        });
        if (window)
            legacy.push(window);
    };

    addLegacy('five_hour', 'session', FIVE_HOUR_SECONDS);
    addLegacy('seven_day', 'weekly', SEVEN_DAY_SECONDS);
    for (const key of Object.keys(payload ?? {})) {
        const match = /^seven_day_(.+)$/.exec(key);
        if (match) {
            addLegacy(key, 'scoped', SEVEN_DAY_SECONDS,
                humanizeModelToken(match[1]));
        }
    }

    if (legacy.length === 0)
        throw new UsageParseError('No usage limits reported');
    return sortWindows(dedupeWindows(legacy));
}

export function parseAntigravityUsage(payload) {
    const groups = payload?.command?.data?.groups;
    if (!Array.isArray(groups))
        throw new UsageParseError();

    const windows = [];
    for (const [groupIndex, group] of groups.entries()) {
        if (!group || typeof group !== 'object')
            continue;
        const groupName = typeof group.name === 'string' && group.name.trim()
            ? group.name.trim() : `Group ${groupIndex + 1}`;
        const buckets = Array.isArray(group.buckets) ? group.buckets : [];
        for (const [bucketIndex, bucket] of buckets.entries()) {
            if (!bucket || typeof bucket !== 'object')
                continue;
            const remaining = finiteNumber(bucket.remaining_fraction);
            if (remaining === null || remaining < 0 || remaining > 1)
                continue;

            const windowName = typeof bucket.window === 'string'
                ? bucket.window.toLowerCase() : '';
            const bucketName = typeof bucket.name === 'string' && bucket.name.trim()
                ? bucket.name.trim() : '';
            let durationSeconds = null;
            let kind = 'other';

            if (['5h', 'five-hour', '5-hour'].includes(windowName)) {
                durationSeconds = FIVE_HOUR_SECONDS;
                kind = 'session';
            } else if (['weekly', 'week', '7d', '7-day'].includes(windowName)) {
                durationSeconds = SEVEN_DAY_SECONDS;
                kind = 'weekly';
            } else {
                const lowerName = bucketName.toLowerCase();
                if (lowerName.includes('5') || lowerName.includes('five')) {
                    durationSeconds = FIVE_HOUR_SECONDS;
                    kind = 'session';
                } else if (lowerName.includes('week')) {
                    durationSeconds = SEVEN_DAY_SECONDS;
                    kind = 'weekly';
                }
            }

            const idPart = typeof bucket.id === 'string' && bucket.id.trim()
                ? bucket.id.trim() : `${windowName || 'bucket'}:${bucketIndex}`;
            const window = makeWindow({
                key: `antigravity:${groupName}:${idPart}`,
                group: groupName,
                label: formatWindowLabel(durationSeconds, bucketName || 'Usage'),
                kind,
                usedPercent: (1 - remaining) * 100,
                durationSeconds,
                resetAt: parseResetAt(bucket.reset_time ?? bucket.reset_at),
            });
            if (window)
                windows.push(window);
        }
    }

    if (windows.length === 0)
        throw new UsageParseError();
    return sortWindows(dedupeWindows(windows));
}

export function selectPanelWindow(windows) {
    const valid = (windows ?? []).filter(window =>
        window && Number.isFinite(window.usedPercent));
    if (valid.length === 0)
        return null;
    const short = valid.filter(window => window.kind === 'session' ||
        (Number.isFinite(window.durationSeconds) && window.durationSeconds <= 6 * 3600));
    const pool = short.length > 0 ? short : valid;
    return pool.reduce((best, window) =>
        window.usedPercent > best.usedPercent ? window : best);
}

export function panelPercent(windows) {
    const window = selectPanelWindow(windows);
    return window === null ? null : roundPercent(window.usedPercent);
}

export function roundPercent(value) {
    const number = finiteNumber(value);
    return number === null ? null : Math.max(0, Math.round(number));
}

export function meterFraction(value) {
    const number = finiteNumber(value);
    if (number === null)
        return 0;
    return Math.max(0, Math.min(100, number)) / 100;
}

export function severityForPercent(value) {
    const number = finiteNumber(value);
    if (number === null)
        return 'ok';
    if (number >= 95)
        return 'crit';
    if (number >= 80)
        return 'warn';
    return 'ok';
}

export function formatResetCountdown(resetAt, now = Date.now()) {
    if (!Number.isFinite(resetAt))
        return null;
    const diff = resetAt - now;
    if (diff <= 0)
        return 'Resetting now';
    const totalMinutes = Math.floor(diff / 60000);
    if (totalMinutes < 1)
        return 'Resets in <1m';
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    if (days > 0)
        return hours > 0 ? `Resets in ${days}d ${hours}h` : `Resets in ${days}d`;
    if (hours > 0)
        return minutes > 0 ? `Resets in ${hours}h ${minutes}m` : `Resets in ${hours}h`;
    return `Resets in ${minutes}m`;
}

export function formatLastUpdated(fetchedAt, now = Date.now()) {
    if (!Number.isFinite(fetchedAt))
        return 'Never updated';
    const diff = Math.max(0, now - fetchedAt);
    if (diff < 60000)
        return 'Updated just now';
    const minutes = Math.floor(diff / 60000);
    if (minutes < 60)
        return `Updated ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24)
        return `Updated ${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
    const days = Math.floor(hours / 24);
    return `Updated ${days} ${days === 1 ? 'day' : 'days'} ago`;
}

function isWindowExpired(window, now = Date.now()) {
    return window !== null && Number.isFinite(window.resetAt) && window.resetAt <= now;
}

export function effectiveState(state, now = Date.now()) {
    if (!state)
        return 'loading';
    if (state.windows?.length > 0) {
        if (state.state !== 'ready' && state.state !== 'stale')
            return 'stale';
        if (state.state === 'ready' &&
            state.windows.some(window => isWindowExpired(window, now)))
            return 'stale';
    }
    return state.state;
}

export function accessibleSummary(states, now = Date.now()) {
    return (states ?? []).map(state => {
        const stateName = effectiveState(state, now);
        const percent = panelPercent(state.windows);
        if (stateName === 'loading' || stateName === 'refreshing')
            return `${state.name}: loading`;
        if (percent === null) {
            if (stateName === 'unauthenticated')
                return `${state.name}: sign in required`;
            if (stateName === 'unavailable')
                return `${state.name}: unavailable`;
            return `${state.name}: no usage data`;
        }
        const window = selectPanelWindow(state.windows);
        const label = window?.label ? ` (${window.label})` : '';
        const stale = stateName === 'stale' ? ' (stale)' : '';
        return `${state.name}: ${percent}% used${label}${stale}`;
    }).join('. ');
}
