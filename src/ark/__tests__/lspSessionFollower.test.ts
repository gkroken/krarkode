import { describe, expect, test, vi } from 'vitest';
import { LspSessionFollower } from '../lspSessionFollower';

describe('LspSessionFollower', () => {
    test('restarts when the R session changes, not for Python sessions', async () => {
        let rFile: string | undefined;
        const restart = vi.fn(async () => {});
        const follower = new LspSessionFollower(async () => rFile, restart, () => {});

        // A Python session becomes active; there is no R session: nothing to restart.
        await follower.update();
        expect(restart).not.toHaveBeenCalled();

        rFile = '/s/R/connection.json';
        await follower.update();
        expect(restart).toHaveBeenCalledTimes(1);

        // Switching to Python and back: the R session the server uses stays the same.
        await follower.update();
        await follower.update();
        expect(restart).toHaveBeenCalledTimes(1);

        rFile = '/s/R-2/connection.json';
        await follower.update();
        expect(restart).toHaveBeenCalledTimes(2);
    });

    test('runs restarts one at a time', async () => {
        const files = ['a', 'b'];
        let running = 0;
        let overlapped = false;
        const restart = vi.fn(async () => {
            running++;
            overlapped ||= running > 1;
            await new Promise((resolve) => setTimeout(resolve, 10));
            running--;
        });
        const follower = new LspSessionFollower(async () => files.shift(), restart, () => {});
        const first = follower.update();
        const second = follower.update();
        await Promise.all([first, second]);
        expect(restart).toHaveBeenCalledTimes(2);
        expect(overlapped).toBe(false);
    });

    test('a failed restart is reported and later updates still run', async () => {
        let rFile = 'a';
        const errors: unknown[] = [];
        const restart = vi.fn(async () => {
            if (rFile === 'a') {
                throw new Error('boom');
            }
        });
        const follower = new LspSessionFollower(async () => rFile, restart, (err) => errors.push(err));
        await follower.update();
        expect(errors).toHaveLength(1);
        // The same session again: the failed restart is retried (krarkode-760d3cf-N1).
        await follower.update();
        expect(errors).toHaveLength(2);
        expect(restart).toHaveBeenCalledTimes(2);
        rFile = 'b';
        await follower.update();
        expect(errors).toHaveLength(2);
        expect(restart).toHaveBeenCalledTimes(3);
    });
});
