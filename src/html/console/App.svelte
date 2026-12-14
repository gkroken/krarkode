<script lang="ts">
    import { onMount, tick } from 'svelte';
    import AnsiText from './AnsiText.svelte';
    import CodeText from './CodeText.svelte';
    import InputEditor from './InputEditor.svelte';
    import { applyOps, draftOnSwitch, promptFor, promptWidth } from './transcript';
    import { defaultPairSettings, type PairSettings } from './pairs';
    import type { CompletionItem, FromView, SessionStatus, ToView, TranscriptItem } from './protocol';

    declare const acquireVsCodeApi: () => {
        postMessage(message: unknown): void;
        getState(): unknown;
        setState(state: unknown): void;
    };
    const vscode = acquireVsCodeApi();
    const saved = (vscode.getState() ?? {}) as { drafts?: Record<string, string> };
    const drafts: Record<string, string> = saved.drafts ?? {};

    let sessions = $state<Array<{ id: string; label: string; language: 'r' | 'python' }>>([]);
    let active = $state<string | undefined>(undefined);
    let language = $state<'r' | 'python'>('r');
    const languageName = $derived(language === 'python' ? 'Python' : 'R');
    let status = $state<SessionStatus | undefined>(undefined);
    let version = $state<string | undefined>(undefined);
    let prompt = $state<string | undefined>(undefined);
    let pairs = $state<PairSettings>(defaultPairSettings);
    let queued = $state(0);
    let items = $state<TranscriptItem[]>([]);
    let scroller: HTMLDivElement;
    let editor: ReturnType<typeof InputEditor> | undefined = $state();
    let promptInput: HTMLInputElement | undefined = $state();
    let promptValue = $state('');

    let nextId = 1;
    // Request id → resolver; not state anything renders.
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const waiting = new Map<number, (value: unknown) => void>();

    const history = $derived(
        items
            .filter((item): item is Extract<TranscriptItem, { kind: 'input' }> => item.kind === 'input')
            .map((item) => item.code)
            .filter((code, i, all) => i === 0 || code !== all[i - 1])
            .slice(-500),
    );
    const openPrompt = $derived(items.findLastIndex((item) => item.kind === 'prompt' && item.state === 'open'));
    const busy = $derived(status === 'busy');

    function post(message: FromView): void {
        vscode.postMessage(message);
    }

    function request<T>(body: (id: number) => FromView): Promise<T | undefined> {
        const id = nextId++;
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                waiting.delete(id);
                resolve(undefined);
            }, 4000);
            waiting.set(id, (value) => {
                clearTimeout(timer);
                resolve(value as T);
            });
            post(body(id));
        });
    }

    async function complete(code: string, cursor: number): Promise<CompletionItem[]> {
        return (await request<CompletionItem[]>((id) => ({ type: 'complete', id, code, cursor }))) ?? [];
    }

    function atBottom(): boolean {
        return !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
    }

    async function scrollToBottom(): Promise<void> {
        await tick();
        if (scroller) {
            scroller.scrollTop = scroller.scrollHeight;
        }
    }

    function handle(message: ToView): void {
        const follow = atBottom();
        switch (message.type) {
            case 'state': {
                const from = active;
                if (message.active && message.active !== from) {
                    // A new session taking over the Console: what was being typed comes
                    // with it, and so does the keyboard (draftOnSwitch).
                    const carried = draftOnSwitch(drafts, from, message.active, message.fresh ?? false);
                    if (carried && carried !== drafts[message.active]) {
                        drafts[message.active] = carried;
                        vscode.setState({ drafts });
                    }
                    const el = document.activeElement;
                    if (el instanceof HTMLTextAreaElement && /console input$/.test(el.getAttribute('aria-label') ?? '')) {
                        void tick().then(() => editor?.focus());
                    }
                }
                sessions = message.sessions;
                active = message.active;
                language = message.language ?? 'r';
                status = message.status;
                version = message.version;
                prompt = message.prompt;
                pairs = message.pairs ?? defaultPairSettings;
                queued = message.queued;
                break;
            }
            case 'transcript':
                items = message.items;
                void scrollToBottom();
                return;
            case 'ops':
                if (message.session === active) {
                    items = applyOps(items, message.ops);
                }
                break;
            case 'completions':
                waiting.get(message.id)?.(message.items);
                waiting.delete(message.id);
                return;
            case 'focusInput':
                focusInput();
                return;
            case 'setInput':
                editor?.setCode(message.code);
                return;
        }
        if (follow) {
            void scrollToBottom();
        }
    }

    function focusInput(): void {
        if (openPrompt >= 0) {
            promptInput?.focus();
        } else {
            editor?.focus();
        }
    }

    $effect(() => {
        // A new prompt from R (readline, a password): put the cursor in it.
        if (openPrompt >= 0) {
            promptValue = '';
            void tick().then(() => promptInput?.focus());
        }
    });

    function answerPrompt(event: KeyboardEvent): void {
        if (event.key === 'Enter') {
            event.preventDefault();
            post({ type: 'inputReply', value: promptValue });
            promptValue = '';
            void tick().then(() => editor?.focus());
        } else if (event.key === 'c' && event.ctrlKey && !promptInput?.value) {
            event.preventDefault();
            post({ type: 'interrupt' });
        }
    }

    function onTranscriptClick(): void {
        if (!window.getSelection()?.toString()) {
            focusInput();
        }
    }

    function saveDraft(code: string): void {
        if (!active) {
            return;
        }
        if (code) {
            drafts[active] = code;
        } else {
            delete drafts[active];
        }
        vscode.setState({ drafts });
    }

    onMount(() => {
        const listener = (event: MessageEvent<ToView>) => handle(event.data);
        window.addEventListener('message', listener);
        post({ type: 'ready' });
        return () => window.removeEventListener('message', listener);
    });

    const statusLabel: Record<SessionStatus, string> = {
        starting: 'Starting',
        idle: 'Idle',
        busy: 'Busy',
        exited: 'Exited',
    };
</script>

<div class="console">
    <header>
        <div class="session">
            <span class="dot status-{status ?? 'none'}" title={status ? statusLabel[status] : 'No session'}></span>
            {#if sessions.length > 0}
                <select
                    aria-label="Session"
                    value={active ?? ''}
                    onchange={(e) => post({ type: 'selectSession', name: (e.currentTarget as HTMLSelectElement).value })}
                >
                    {#if !active}<option value="" disabled>Select a session</option>{/if}
                    {#each sessions as session (session.id)}<option value={session.id}>{session.label}</option>{/each}
                </select>
                <button
                    class="rename"
                    title="Rename this session"
                    aria-label="Rename this session"
                    disabled={!active}
                    onclick={() => post({ type: 'rename' })}
                >
                    <span class="codicon codicon-edit"></span>
                </button>
            {:else}
                <span class="muted">No R session</span>
            {/if}
            {#if version}<span class="muted version">{version}</span>{/if}
            {#if queued > 0}<span class="muted">{queued} queued</span>{/if}
        </div>
        <div class="actions">
            <button title="New session" aria-label="New session" onclick={() => post({ type: 'newSession' })}>
                <span class="codicon codicon-add"></span>
            </button>
            <button
                title="Interrupt {languageName} (Ctrl+C)"
                aria-label="Interrupt {languageName}"
                disabled={!busy}
                onclick={() => post({ type: 'interrupt' })}
            >
                <span class="codicon codicon-debug-stop"></span>
            </button>
            <button title="Restart {languageName}" aria-label="Restart {languageName}" disabled={!active} onclick={() => post({ type: 'restart' })}>
                <span class="codicon codicon-debug-restart"></span>
            </button>
            <button
                title="Shut down this session"
                aria-label="Shut down this session"
                disabled={!active}
                onclick={() => post({ type: 'stop' })}
            >
                <span class="codicon codicon-debug-disconnect"></span>
            </button>
            <button title="Clear console (Ctrl+L)" aria-label="Clear console" onclick={() => post({ type: 'clear' })}>
                <span class="codicon codicon-clear-all"></span>
            </button>
        </div>
    </header>

    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="transcript" bind:this={scroller} onclick={onTranscriptClick}>
        {#each items as item, i (i)}
            {#if item.kind === 'input'}
                <div class="input-echo">
                    {#each item.code.split('\n') as line, j (j)}
                        <div class="line">
                            <span class="prompt" style:width={promptWidth(language, item.prompt)}>{promptFor(language, j, item.prompt)}</span><span class="code"><CodeText code={line} {language} /></span>
                        </div>
                    {/each}
                </div>
            {:else if item.kind === 'output'}
                <AnsiText text={item.text} />
            {:else if item.kind === 'prompt'}
                <div class="readline">
                    <span class="readline-prompt">{item.prompt}</span>
                    {#if item.state === 'open' && i === openPrompt}
                        <input
                            bind:this={promptInput}
                            bind:value={promptValue}
                            type={item.password ? 'password' : 'text'}
                            onkeydown={answerPrompt}
                            autocomplete="off"
                            spellcheck="false"
                            aria-label={item.password ? `Password asked by ${languageName}` : `Answer to ${languageName}`}
                        />
                    {:else if item.state === 'answered'}
                        <span>{item.password ? '••••••' : (item.answer ?? '')}</span>
                    {:else}
                        <span class="muted">(no answer)</span>
                    {/if}
                </div>
            {:else}
                <div class="info" class:error={item.tone === 'error'} class:muted={item.tone === 'muted'}>{item.text}</div>
            {/if}
        {/each}

        {#if openPrompt < 0}
            {#key active}
                <InputEditor
                    bind:this={editor}
                    {history}
                    initial={active ? (drafts[active] ?? '') : ''}
                    {complete}
                    onSubmit={(code) => {
                        post({ type: 'execute', code });
                        void scrollToBottom();
                    }}
                    onInterrupt={() => busy && post({ type: 'interrupt' })}
                    onClear={() => post({ type: 'clear' })}
                    onDraft={saveDraft}
                    {language}
                    {prompt}
                    {pairs}
                />
            {/key}
        {/if}
    </div>
</div>

<style>
    :global(html),
    :global(body),
    :global(#svelte-root) {
        height: 100%;
        margin: 0;
        padding: 0;
        overflow: hidden;
    }
    :global(body) {
        --console-fg: var(--vscode-terminal-foreground, var(--vscode-editor-foreground));
        --console-bg: var(--vscode-panel-background, var(--vscode-editor-background));
        --console-prompt: var(--vscode-terminal-ansiBlue, var(--vscode-textLink-foreground));
        background: var(--console-bg);
        color: var(--console-fg);
    }
    .console {
        display: flex;
        flex-direction: column;
        height: 100%;
        font-family: var(--vscode-editor-font-family);
        font-size: var(--vscode-editor-font-size);
        font-weight: var(--vscode-editor-font-weight);
        line-height: 1.4;
    }
    header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 2px 8px;
        min-height: 26px;
        font-family: var(--vscode-font-family);
        font-size: var(--vscode-font-size);
        border-bottom: 1px solid var(--vscode-panel-border, transparent);
    }
    .session {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
    }
    select {
        background: var(--vscode-dropdown-background);
        color: var(--vscode-dropdown-foreground);
        border: 1px solid var(--vscode-dropdown-border);
        font: inherit;
        padding: 1px 4px;
        max-width: 16em;
    }
    .dot {
        flex: none;
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: var(--vscode-descriptionForeground);
    }
    .status-idle {
        background: var(--vscode-testing-iconPassed, #3c3);
    }
    .status-busy {
        background: var(--vscode-editorWarning-foreground, #cc3);
        animation: pulse 1s ease-in-out infinite;
    }
    .status-exited {
        background: var(--vscode-errorForeground, #c33);
    }
    @keyframes pulse {
        50% {
            opacity: 0.35;
        }
    }
    .actions {
        display: flex;
        gap: 2px;
    }
    .actions button,
    .rename {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 24px;
        height: 22px;
        padding: 0;
        border: 0;
        border-radius: 4px;
        background: transparent;
        color: var(--vscode-icon-foreground);
        cursor: pointer;
    }
    .actions button:hover:not(:disabled),
    .rename:hover:not(:disabled) {
        background: var(--vscode-toolbar-hoverBackground);
    }
    .actions button:disabled,
    .rename:disabled {
        opacity: 0.4;
        cursor: default;
    }
    .actions button:focus-visible {
        outline: 1px solid var(--vscode-focusBorder);
    }
    .transcript {
        flex: 1;
        overflow-y: auto;
        padding: 4px 8px 12px 8px;
        cursor: text;
    }
    .input-echo .line {
        display: flex;
    }
    .prompt {
        flex: none;
        width: 2ch;
        color: var(--console-prompt);
        user-select: none;
    }
    .code {
        white-space: pre-wrap;
        word-break: break-word;
    }
    .readline {
        display: flex;
        align-items: baseline;
        white-space: pre;
    }
    .readline input {
        flex: 1;
        min-width: 4em;
        padding: 0;
        border: 0;
        border-bottom: 1px solid var(--vscode-focusBorder);
        outline: none;
        background: transparent;
        color: inherit;
        font: inherit;
    }
    .info {
        white-space: pre-wrap;
        margin: 2px 0;
    }
    .error {
        color: var(--vscode-errorForeground);
    }
    .muted {
        color: var(--vscode-descriptionForeground);
    }
    .version {
        white-space: nowrap;
    }
</style>
