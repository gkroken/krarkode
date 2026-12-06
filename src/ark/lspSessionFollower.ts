/**
 * Restarts Ark's language server when the R session it uses changes, and only then.
 *
 * The language server runs on an R session (the active one if it is R, else the R
 * session used last, else a background kernel of its own). Restarting it on every
 * active-session change, Python sessions included, did nothing useful for Python and
 * let two restarts overlap when a session restarted (active session cleared, then set
 * again): the first restart cleared the "intentional" flag while the second was still
 * closing its connection, so the user saw "Ark Language Server connection closed
 * unexpectedly". Restarts now run one at a time, each only if the R session changed.
 */
export class LspSessionFollower {
    private current: string | undefined;
    private queue: Promise<void> = Promise.resolve();

    constructor(
        /** Which R session (and kernel) the language server should use. */
        private readonly rSessionFile: () => Promise<string | undefined>,
        private readonly restart: () => Promise<void>,
        private readonly onError: (err: unknown) => void,
    ) {}

    /** Call when the active session changes; resolves once any restart has finished. */
    update(): Promise<void> {
        this.queue = this.queue.then(async () => {
            try {
                const next = await this.rSessionFile();
                if (next === this.current) {
                    return;
                }
                this.current = next;
                await this.restart();
            } catch (err) {
                // Forget it, so the next session event tries again (krarkode-760d3cf-N1).
                this.current = undefined;
                this.onError(err);
            }
        });
        return this.queue;
    }
}
