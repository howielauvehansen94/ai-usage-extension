import GLib from 'gi://GLib';

import {httpGetJson, readJsonFile} from '../transport.js';
import {UsageError, UsageParseError, parseClaudeUsage} from '../usageModel.js';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

function getClaudeCredentialsPath() {
    let configDir = GLib.getenv('CLAUDE_CONFIG_DIR')?.trim();
    if (configDir?.startsWith('~/'))
        configDir = GLib.build_filenamev([GLib.get_home_dir(), configDir.slice(2)]);
    if (!configDir)
        configDir = GLib.build_filenamev([GLib.get_home_dir(), '.claude']);
    return GLib.build_filenamev([configDir, '.credentials.json']);
}

export async function fetchClaudeUsage({session, cancellable = null, now = Date.now()}) {
    const root = await readJsonFile(getClaudeCredentialsPath(), cancellable);
    const oauth = root?.claudeAiOauth;
    const accessToken = typeof oauth?.accessToken === 'string' ? oauth.accessToken.trim() : '';
    if (!accessToken)
        throw new UsageError('Sign in with Claude Code to see usage', {code: 'unauthenticated'});

    const expiresAt = Number(oauth.expiresAt);
    if (Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= now)
        throw new UsageError('Open Claude Code to renew your session', {code: 'unauthenticated'});

    const headers = {
        'Authorization': `Bearer ${accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'anthropic-version': '2023-06-01',
        'Accept': 'application/json',
    };

    try {
        const payload = await httpGetJson(USAGE_URL, headers, {session, cancellable});
        return parseClaudeUsage(payload);
    } catch (error) {
        if (error instanceof UsageError && error.code === 'unauthenticated') {
            throw new UsageError('Open Claude Code to renew your session', {
                code: 'unauthenticated',
            });
        }
        if (error instanceof UsageParseError)
            throw new UsageError(error.message || 'No usage limits reported', {
                code: 'unavailable',
            });
        throw error;
    }
}
