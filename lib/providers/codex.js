import GLib from 'gi://GLib';

import {httpGetJson, readJsonFile} from '../transport.js';
import {UsageError, UsageParseError, parseCodexUsage} from '../usageModel.js';

const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const REFERER = 'https://chatgpt.com/codex/cloud/settings/analytics';

function getCodexAuthPath() {
    const codexHome = GLib.getenv('CODEX_HOME')?.trim();
    const base = codexHome || GLib.build_filenamev([GLib.get_home_dir(), '.codex']);
    return GLib.build_filenamev([base, 'auth.json']);
}

export async function fetchCodexUsage({session, cancellable = null, now = Date.now()}) {
    const auth = await readJsonFile(getCodexAuthPath(), cancellable);
    const tokens = auth?.tokens && typeof auth.tokens === 'object' ? auth.tokens : {};
    const accessToken = typeof tokens.access_token === 'string'
        ? tokens.access_token.trim().replace(/^Bearer\s+/i, '').trim()
        : '';
    if (!accessToken)
        throw new UsageError('Sign in with Codex to see usage', {code: 'unauthenticated'});

    const accountId = typeof tokens.account_id === 'string' ? tokens.account_id.trim() : '';
    const headers = {
        'Accept': '*/*',
        'Authorization': `Bearer ${accessToken}`,
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache',
        'Referer': REFERER,
        'oai-language': 'en-US',
        'x-openai-target-path': '/backend-api/wham/usage',
        'x-openai-target-route': '/backend-api/wham/usage',
    };
    if (accountId)
        headers['ChatGPT-Account-Id'] = accountId;

    try {
        const payload = await httpGetJson(USAGE_URL, headers, {session, cancellable});
        return parseCodexUsage(payload, {now});
    } catch (error) {
        if (error instanceof UsageError && error.code === 'unauthenticated') {
            throw new UsageError('Sign in with Codex to see usage', {
                code: 'unauthenticated',
            });
        }
        if (error instanceof UsageParseError)
            throw new UsageError('Usage data unavailable', {code: 'error'});
        throw error;
    }
}
