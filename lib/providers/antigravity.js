import GLib from 'gi://GLib';

import {runCommandJson} from '../transport.js';
import {UsageError, UsageParseError, parseAntigravityUsage} from '../usageModel.js';

function findAntigravityCli() {
    const inPath = GLib.find_program_in_path('agy');
    if (inPath)
        return inPath;
    const fallback = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'agy']);
    if (GLib.file_test(fallback, GLib.FileTest.IS_EXECUTABLE))
        return fallback;
    return null;
}

export async function fetchAntigravityUsage({cancellable = null} = {}) {
    const executable = findAntigravityCli();
    if (!executable)
        throw new UsageError('Antigravity CLI not found', {code: 'unavailable'});

    const payload = await runCommandJson(
        [executable, '-p', '/usage', '--output-format', 'json'],
        {cancellable},
    );
    try {
        return parseAntigravityUsage(payload);
    } catch (error) {
        if (error instanceof UsageParseError)
            throw new UsageError('Usage data unavailable', {code: 'unavailable'});
        throw error;
    }
}
