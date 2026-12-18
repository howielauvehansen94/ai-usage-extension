// Synthetic parser/model/transport/controller checks. Run with: gjs -m tests/run.js
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {httpGetJson, parseHttpResponse, runCommandJson} from '../lib/transport.js';
import {UsageController} from '../lib/controller.js';
import {
    FIVE_HOUR_SECONDS,
    SEVEN_DAY_SECONDS,
    UsageError,
    UsageParseError,
    accessibleSummary,
    effectiveState,
    formatLastUpdated,
    formatResetCountdown,
    formatWindowLabel,
    meterFraction,
    panelPercent,
    parseAntigravityUsage,
    parseClaudeUsage,
    parseCodexUsage,
    roundPercent,
    selectPanelWindow,
    severityForPercent,
} from '../lib/usageModel.js';

function deepEqualValue(actual, expected, path = 'value') {
    if (Array.isArray(expected)) {
        assert.ok(Array.isArray(actual), `${path} is not an array`);
        assert.equal(actual.length, expected.length, `${path} length`);
        expected.forEach((value, index) =>
            deepEqualValue(actual[index], value, `${path}[${index}]`));
        return;
    }
    if (expected && typeof expected === 'object') {
        for (const key of Object.keys(expected))
            deepEqualValue(actual?.[key], expected[key], `${path}.${key}`);
        return;
    }
    assert.equal(actual, expected, path);
}

const assert = {
    ok(value, message = 'expected truthy value') {
        if (!value)
            throw new Error(message);
    },
    equal(actual, expected, message = '') {
        if (actual !== expected) {
            throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
        }
    },
    deepEqual: deepEqualValue,
    throws(fn, errorType) {
        try {
            fn();
        } catch (error) {
            if (errorType && !(error instanceof errorType))
                throw new Error(`wrong error type: ${error}`);
            return error;
        }
        throw new Error('expected function to throw');
    },
};

let passed = 0;
async function test(name, fn) {
    await fn();
    passed += 1;
    print(`ok - ${name}`);
}

async function assertRejects(promise, code) {
    try {
        await promise;
    } catch (error) {
        if (code !== undefined)
            assert.equal(error?.code, code, 'error code');
        return error;
    }
    throw new Error(`expected rejection with code ${code}`);
}

await test('codex primary and secondary windows', () => {
    const now = 1_700_000_000_000;
    const windows = parseCodexUsage({
        rate_limit: {
            primary_window: {
                used_percent: 42.4,
                limit_window_seconds: 18000,
                reset_at: 1_700_000_600,
            },
            secondary_window: {
                used_percent: 81,
                limit_window_seconds: 604800,
                reset_after_seconds: 3600,
            },
        },
    }, {now});
    assert.equal(windows.length, 2);
    assert.equal(windows[0].kind, 'session');
    assert.equal(windows[0].label, '5 hours');
    assert.equal(windows[0].usedPercent, 42.4);
    assert.equal(windows[0].resetAt, 1_700_000_600_000);
    assert.equal(windows[1].kind, 'weekly');
    assert.equal(windows[1].resetAt, now + 3600_000);
});

await test('codex rejects empty payload and non-finite percentages', () => {
    assert.throws(() => parseCodexUsage({}), UsageParseError);
    assert.throws(() => parseCodexUsage({
        rate_limit: {primary_window: {used_percent: null}},
    }), UsageParseError);
    assert.throws(() => parseCodexUsage({
        rate_limit: {primary_window: {used_percent: 'NaN'}},
    }), UsageParseError);
});

await test('claude structured limits preferred over legacy', () => {
    const windows = parseClaudeUsage({
        limits: [
            {
                kind: 'session',
                percent: 33,
                resets_at: '2026-12-18T20:00:00Z',
            },
            {
                kind: 'weekly_scoped',
                percent: 12,
                resets_at: '2026-12-25T00:00:00Z',
                scope: {model: {display_name: 'Opus'}},
            },
            {
                kind: 'weekly_all',
                percent: 71,
                resets_at: '2026-12-25T00:00:00Z',
            },
        ],
        five_hour: {utilization: 99},
    });
    assert.equal(windows.length, 3);
    assert.deepEqual(windows.map(w => w.kind), ['session', 'weekly', 'scoped']);
    assert.equal(windows[2].group, 'Opus');
    assert.equal(windows[0].resetAt, Date.parse('2026-12-18T20:00:00Z'));
});

await test('claude legacy fallback', () => {
    const windows = parseClaudeUsage({
        five_hour: {utilization: 10, resets_at: 1_700_000_000},
        seven_day: {utilization: 55, resets_at: 1_700_100_000},
        seven_day_opus: {utilization: 5, resets_at: 1_700_100_000},
    });
    assert.equal(windows.length, 3);
    assert.equal(windows[0].durationSeconds, FIVE_HOUR_SECONDS);
    assert.equal(windows[1].durationSeconds, SEVEN_DAY_SECONDS);
    assert.equal(windows[2].group, 'Opus');
    assert.equal(windows[0].resetAt, 1_700_000_000_000);
});

await test('claude rejects empty payload', () => {
    assert.throws(() => parseClaudeUsage({}), UsageParseError);
});

await test('claude spend-only response reports no usage limits', () => {
    const error = assert.throws(() => parseClaudeUsage({
        limits: [],
        five_hour: null,
        seven_day: null,
        spend: {percent: 93, severity: 'critical'},
        extra_usage: {is_enabled: true, utilization: 92.86},
    }), UsageParseError);
    assert.equal(error.message, 'No usage limits reported');
});

await test('antigravity groups, buckets and used percent', () => {
    const windows = parseAntigravityUsage({
        command: {
            data: {
                groups: [
                    {
                        name: 'Gemini Models',
                        buckets: [
                            {
                                id: 'gemini-5h',
                                window: '5h',
                                remaining_fraction: 0.6,
                                reset_time: '2026-12-18T22:00:00Z',
                            },
                            {
                                id: 'gemini-week',
                                window: 'weekly',
                                remaining_fraction: 0.9,
                                reset_time: '2026-12-25T00:00:00Z',
                            },
                        ],
                    },
                    {
                        name: 'Claude and GPT models',
                        buckets: [
                            {
                                id: 'claude-5h',
                                window: '5h',
                                remaining_fraction: 0.25,
                                reset_time: '2026-12-18T22:00:00Z',
                            },
                        ],
                    },
                ],
            },
        },
    });
    assert.equal(windows.length, 3);
    const claude = windows.find(w => w.key.includes('Claude'));
    assert.ok(claude);
    assert.equal(claude.usedPercent, 75);
    assert.equal(claude.kind, 'session');
    assert.equal(claude.group, 'Claude and GPT models');
});

await test('antigravity rejects bad shapes', () => {
    assert.throws(() => parseAntigravityUsage({}), UsageParseError);
    assert.throws(() => parseAntigravityUsage({
        command: {data: {groups: [{name: 'x', buckets: [
            {remaining_fraction: 1.5, window: '5h'},
        ]}]}},
    }), UsageParseError);
});

await test('panel selection picks highest session window else highest overall', () => {
    const sessionA = {kind: 'session', usedPercent: 20, durationSeconds: 18000};
    const sessionB = {kind: 'session', usedPercent: 55, durationSeconds: 18000};
    const weekly = {kind: 'weekly', usedPercent: 90, durationSeconds: 604800};
    assert.equal(selectPanelWindow([weekly, sessionA, sessionB]), sessionB);
    assert.equal(selectPanelWindow([weekly]), weekly);
    assert.equal(selectPanelWindow([]), null);
    assert.equal(panelPercent([sessionA]), 20);
    assert.equal(panelPercent([]), null);
});

await test('severity thresholds and meter clamping', () => {
    assert.equal(severityForPercent(79.9), 'ok');
    assert.equal(severityForPercent(80), 'warn');
    assert.equal(severityForPercent(94.9), 'warn');
    assert.equal(severityForPercent(95), 'crit');
    assert.equal(severityForPercent(roundPercent(94.6)), 'crit');
    assert.equal(severityForPercent(roundPercent(79.6)), 'warn');
    assert.equal(severityForPercent(null), 'ok');
    assert.equal(meterFraction(-5), 0);
    assert.equal(meterFraction(150), 1);
    assert.equal(meterFraction('bad'), 0);
    assert.equal(roundPercent(42.6), 43);
    assert.equal(roundPercent(null), null);
});

await test('labels and countdowns', () => {
    assert.equal(formatWindowLabel(18000), '5 hours');
    assert.equal(formatWindowLabel(604800), '7 days');
    assert.equal(formatWindowLabel(null, 'Usage'), 'Usage');
    const now = Date.parse('2026-12-18T12:00:00Z');
    assert.equal(formatResetCountdown(Date.parse('2026-12-18T11:59:00Z'), now), 'Resetting now');
    assert.equal(formatResetCountdown(now + 30_000, now), 'Resets in <1m');
    assert.equal(formatResetCountdown(now + 125 * 60_000, now), 'Resets in 2h 5m');
    assert.equal(formatResetCountdown(now + 26 * 3600_000, now), 'Resets in 1d 2h');
    assert.equal(formatLastUpdated(now - 10_000, now), 'Updated just now');
    assert.equal(formatLastUpdated(now - 5 * 60_000, now), 'Updated 5 minutes ago');
    assert.equal(formatLastUpdated(null, now), 'Never updated');
});

await test('effective state marks past-reset data stale', () => {
    const now = 1000;
    assert.equal(effectiveState({
        state: 'ready',
        windows: [{resetAt: 500}],
    }, now), 'stale');
    assert.equal(effectiveState({
        state: 'ready',
        windows: [{resetAt: 5000}],
    }, now), 'ready');
    assert.equal(effectiveState(null, now), 'loading');
});

await test('accessible summary describes each provider', () => {
    const now = 1000;
    const summary = accessibleSummary([
        {
            name: 'Codex',
            state: 'ready',
            windows: [{label: '5 hours', kind: 'session', usedPercent: 40, resetAt: 5000}],
        },
        {
            name: 'Claude Code',
            state: 'unauthenticated',
            windows: [],
        },
        {
            name: 'Antigravity',
            state: 'loading',
            windows: [],
        },
    ], now);
    assert.equal(
        summary,
        'Codex: 40% used (5 hours). Claude Code: sign in required. Antigravity: loading',
    );
});

const fakeSession = {
    send_and_read_async() {
        throw new Error('session must not be used');
    },
};

await test('httpGetJson allows only https hosts on the allowlist', async () => {
    const error = await assertRejects(httpGetJson(
        'https://example.com/usage', {}, {session: fakeSession},
    ), 'error');
    assert.ok(error instanceof UsageError);
});

await test('http response classifies status before parsing body', () => {
    let error = assert.throws(
        () => parseHttpResponse(401, null, '<html>Unauthorized</html>'), UsageError);
    assert.equal(error.code, 'unauthenticated');

    error = assert.throws(
        () => parseHttpResponse(429, '120', 'Too Many Requests'), UsageError);
    assert.equal(error.code, 'rate-limited');
    assert.equal(error.retryAfterMs, 120_000);

    error = assert.throws(() => parseHttpResponse(500, null, 'oops'), UsageError);
    assert.equal(error.code, 'error');

    error = assert.throws(() => parseHttpResponse(200, null, 'not json'), UsageError);
    assert.equal(error.code, 'error');

    assert.deepEqual(parseHttpResponse(200, null, '{"ok":true}'), {ok: true});
});

const ECHO = GLib.find_program_in_path('echo') ?? '/bin/echo';
const SLEEP = GLib.find_program_in_path('sleep') ?? '/bin/sleep';

await test('runCommandJson succeeds with a cancellable', async () => {
    const result = await runCommandJson([ECHO, '{"ok":true}'], {
        cancellable: new Gio.Cancellable(),
    });
    assert.deepEqual(result, {ok: true});
});

await test('runCommandJson cancellation stops the process', async () => {
    const cancellable = new Gio.Cancellable();
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 30, () => {
        cancellable.cancel();
        return GLib.SOURCE_REMOVE;
    });
    await assertRejects(runCommandJson([SLEEP, '5'], {cancellable}), 'cancelled');
});

await test('runCommandJson times out', async () => {
    const started = Date.now();
    await assertRejects(runCommandJson([SLEEP, '5'], {timeoutSeconds: 1}),
        'unavailable');
    assert.ok(Date.now() - started < 2500, 'timeout took too long');
});

function makeControllerHarness(overrides = {}) {
    let now = Date.UTC(2026, 11, 18, 12, 0, 0);
    const calls = {codex: 0, claude: 0, antigravity: 0};
    const windows = (id, percent) => [{
        key: `${id}:session`,
        group: null,
        label: '5 hours',
        kind: 'session',
        usedPercent: percent,
        durationSeconds: 18000,
        resetAt: now + 1000_000,
    }];
    const behavior = {
        codex: async () => windows('codex', 20),
        claude: async () => windows('claude', 30),
        antigravity: async () => windows('antigravity', 40),
    };
    const fetchers = {};
    for (const id of Object.keys(calls)) {
        fetchers[id] = async args => {
            calls[id] += 1;
            return behavior[id](args);
        };
    }
    const controller = new UsageController({
        fetchers,
        now: () => now,
        createSessionFn: () => ({abort() {}}),
        ...overrides,
    });
    return {
        controller,
        behavior,
        calls,
        now: () => now,
        advance(ms) {
            now += ms;
        },
    };
}

await test('controller retains cache as stale on failure', async () => {
    const h = makeControllerHarness();
    await h.controller.refreshAll();
    const original = h.controller.getState('codex');
    assert.equal(original.state, 'ready');

    h.behavior.codex = async () => {
        throw new UsageError('Unable to refresh', {code: 'error'});
    };
    await h.controller.refreshAll();
    const codex = h.controller.getState('codex');
    assert.equal(codex.state, 'stale');
    assert.equal(codex.errorCode, 'error');
    assert.equal(codex.error, 'Unable to refresh');
    assert.equal(codex.windows.length, 1);
    assert.equal(codex.fetchedAt, original.fetchedAt);
    assert.equal(effectiveState(codex, h.now()), 'stale');
    assert.ok(accessibleSummary(h.controller.getStates(), h.now())
        .includes('Codex: 20% used (5 hours) (stale)'));
    h.controller.destroy();
});

await test('controller clears cache on missing credentials', async () => {
    const h = makeControllerHarness();
    await h.controller.refreshAll();
    h.behavior.claude = async () => {
        throw new UsageError('Open Claude Code to renew your session', {
            code: 'unauthenticated',
        });
    };
    await h.controller.refreshAll();
    const claude = h.controller.getState('claude');
    assert.equal(claude.state, 'unauthenticated');
    assert.equal(claude.errorCode, 'unauthenticated');
    assert.equal(claude.windows.length, 0);
    assert.equal(claude.fetchedAt, null);
    h.controller.destroy();
});

await test('controller applies rate-limit backoff', async () => {
    const h = makeControllerHarness();
    h.behavior.antigravity = async () => {
        throw new UsageError('Rate limited · retrying later', {
            code: 'rate-limited',
            retryAfterMs: 60_000,
        });
    };
    await h.controller.refreshAll();
    assert.equal(h.calls.antigravity, 1);
    await h.controller.refreshAll();
    assert.equal(h.calls.antigravity, 1);
    h.advance(59_999);
    await h.controller.refreshAll();
    assert.equal(h.calls.antigravity, 1);
    h.advance(2);
    await h.controller.refreshAll();
    assert.equal(h.calls.antigravity, 2);
    const state = h.controller.getState('antigravity');
    assert.equal(state.state, 'rate-limited');
    assert.equal(state.errorCode, 'rate-limited');
    h.controller.destroy();
});

await test('controller caps exponential backoff at 30 minutes', async () => {
    const h = makeControllerHarness();
    h.behavior.antigravity = async () => {
        throw new UsageError('Rate limited · retrying later', {code: 'rate-limited'});
    };
    let calls = 0;
    for (const minutes of [5, 10, 20, 30, 30]) {
        await h.controller.refreshAll();
        calls += 1;
        assert.equal(h.calls.antigravity, calls);
        h.advance(minutes * 60_000 - 1);
        await h.controller.refreshAll();
        assert.equal(h.calls.antigravity, calls);
        h.advance(1);
    }
    await h.controller.refreshAll();
    assert.equal(h.calls.antigravity, calls + 1);
    h.controller.destroy();
});

await test('controller destroy during refresh is safe', async () => {
    const h = makeControllerHarness();
    let rejectCodex;
    h.behavior.codex = () => new Promise((_resolve, reject) => {
        rejectCodex = reject;
    });
    const pending = h.controller.refreshAll();
    assert.ok(rejectCodex, 'codex fetcher did not start');
    h.controller.destroy();
    rejectCodex(new UsageError('late failure', {code: 'error'}));
    await pending;
});

await test('controller reschedules automatic refresh with new interval', async () => {
    let intervalSeconds = 3600;
    const h = makeControllerHarness({
        getRefreshIntervalSeconds: () => intervalSeconds,
    });
    await h.controller.start();
    assert.equal(h.calls.codex, 1);
    intervalSeconds = 1;
    h.controller.reschedule();
    const refreshed = await new Promise(resolve => {
        const deadline = Date.now() + 3000;
        const poll = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            if (h.calls.codex > 1) {
                resolve(true);
                return GLib.SOURCE_REMOVE;
            }
            if (Date.now() >= deadline) {
                resolve(false);
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
        void poll;
    });
    h.controller.destroy();
    assert.ok(refreshed, 'timer did not refresh after reschedule');
});

await test('effective state marks failed cached data stale', () => {
    assert.equal(effectiveState({
        state: 'error',
        windows: [{resetAt: 5000}],
    }, 1000), 'stale');
    assert.equal(effectiveState({
        state: 'stale',
        windows: [{resetAt: 5000}],
    }, 1000), 'stale');
});

print(`\n${passed} tests passed`);
