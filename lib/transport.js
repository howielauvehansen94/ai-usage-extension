import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup';

import {UsageError} from './usageModel.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async', 'load_contents_finish');
Gio._promisify(Soup.Session.prototype, 'send_and_read_async', 'send_and_read_finish');

const ALLOWED_HOSTS = new Set(['chatgpt.com', 'api.anthropic.com']);
const CANCELLED = () => new UsageError('Cancelled', {code: 'cancelled'});
const UNAVAILABLE = () => new UsageError('Usage data unavailable', {
    code: 'unavailable',
});

export function createSession() {
    return new Soup.Session({timeout: 15});
}

export function isCancelledError(error, cancellable = null) {
    if (cancellable?.is_cancelled?.())
        return true;
    if (error?.code === 'cancelled')
        return true;
    return !!error?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

export async function readJsonFile(path, cancellable = null) {
    let contents;
    try {
        [contents] = await Gio.File.new_for_path(path).load_contents_async(cancellable);
    } catch (error) {
        if (isCancelledError(error, cancellable))
            throw CANCELLED();
        return null;
    }

    try {
        return JSON.parse(new TextDecoder().decode(contents));
    } catch {
        return null;
    }
}

function isAllowedUrl(url) {
    try {
        const uri = GLib.Uri.parse(url, GLib.UriFlags.NONE);
        return !!uri && uri.get_scheme() === 'https' &&
            ALLOWED_HOSTS.has(uri.get_host());
    } catch {
        return false;
    }
}

function parseRetryAfterMs(value) {
    if (!value)
        return 0;
    const trimmed = String(value).trim();
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds > 0)
        return seconds * 1000;
    const date = Date.parse(trimmed);
    if (Number.isFinite(date)) {
        const diff = date - Date.now();
        return diff > 0 ? diff : 0;
    }
    return 0;
}

export function parseHttpResponse(status, retryAfter, rawBody) {
    if (status === 401 || status === 403)
        throw new UsageError('Sign in required', {code: 'unauthenticated'});
    if (status === 429) {
        throw new UsageError('Rate limited · retrying later', {
            code: 'rate-limited',
            retryAfterMs: parseRetryAfterMs(retryAfter),
        });
    }
    if (status < 200 || status >= 300)
        throw new UsageError('Unable to refresh', {code: 'error'});

    let payload = null;
    if (rawBody) {
        try {
            payload = JSON.parse(rawBody);
        } catch {
            throw new UsageError('Usage data unavailable', {code: 'error'});
        }
    }

    if (payload === null)
        throw new UsageError('Usage data unavailable', {code: 'error'});
    return payload;
}

export async function httpGetJson(url, headers = {}, {session, cancellable = null} = {}) {
    if (!session)
        throw new UsageError('Unable to refresh', {code: 'error'});
    if (!isAllowedUrl(url))
        throw new UsageError('Unable to refresh', {code: 'error'});

    const message = Soup.Message.new('GET', url);
    if (!message)
        throw new UsageError('Unable to refresh', {code: 'error'});
    message.add_flags(Soup.MessageFlags.NO_REDIRECT);
    const requestHeaders = message.get_request_headers();
    for (const [name, value] of Object.entries(headers)) {
        if (value !== null && value !== undefined && value !== '')
            requestHeaders.append(name, String(value));
    }

    let bytes;
    try {
        bytes = await session.send_and_read_async(
            message, GLib.PRIORITY_DEFAULT, cancellable,
        );
    } catch (error) {
        if (isCancelledError(error, cancellable))
            throw CANCELLED();
        throw new UsageError('Unable to refresh', {code: 'error'});
    }

    if (isCancelledError(null, cancellable))
        throw CANCELLED();

    const status = message.status_code;
    const retryAfter = status === 429
        ? message.get_response_headers().get_one('retry-after') : null;
    const raw = bytes ? new TextDecoder().decode(bytes.get_data()) : '';
    return parseHttpResponse(status, retryAfter, raw);
}

export function runCommandJson(argv, {timeoutSeconds = 20, cancellable = null} = {}) {
    return new Promise((resolve, reject) => {
        let proc;
        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
            });
            launcher.set_cwd(GLib.get_home_dir());
            proc = launcher.spawnv(argv);
        } catch {
            reject(UNAVAILABLE());
            return;
        }

        let settled = false;
        let timeoutId = 0;
        let cancelledId = 0;

        const cleanup = () => {
            if (timeoutId) {
                GLib.source_remove(timeoutId);
                timeoutId = 0;
            }
            if (cancellable && cancelledId) {
                cancellable.disconnect(cancelledId);
                cancelledId = 0;
            }
        };
        const finish = (callback, value) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            callback(value);
        };
        const terminate = () => {
            try {
                proc.force_exit();
            } catch {
                // The process may already have exited.
            }
        };

        if (cancellable)
            cancelledId = cancellable.connect(terminate);

        timeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, timeoutSeconds, () => {
                timeoutId = 0;
                terminate();
                finish(reject, UNAVAILABLE());
                return GLib.SOURCE_REMOVE;
            },
        );

        proc.communicate_utf8_async(null, cancellable, (source, res) => {
            if (settled)
                return;
            try {
                const [, stdout] = source.communicate_utf8_finish(res);
                if (isCancelledError(null, cancellable)) {
                    finish(reject, CANCELLED());
                    return;
                }
                if (!source.get_successful()) {
                    finish(reject, UNAVAILABLE());
                    return;
                }
                finish(resolve, JSON.parse(stdout));
            } catch (error) {
                if (isCancelledError(error, cancellable))
                    finish(reject, CANCELLED());
                else
                    finish(reject, UNAVAILABLE());
            }
        });
    });
}
