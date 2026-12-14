<script lang="ts">
    import { onMount, tick } from 'svelte';
    import CodeText from './CodeText.svelte';
    import { isIncomplete, type ConsoleLanguage } from './highlight';
    import { pythonIndentAfter } from './pyHighlight';
    import { promptFor, promptWidth } from './transcript';
    import type { CompletionItem } from './protocol';
    import { defaultPairSettings, deletePair, typePair, type PairEdit, type PairSettings } from './pairs';

    interface Props {
        history: string[];
        disabled?: boolean;
        complete: (code: string, cursor: number) => Promise<CompletionItem[]>;
        onSubmit: (code: string) => void;
        onInterrupt: () => void;
        onClear: () => void;
        onDraft?: (code: string) => void;
        initial?: string;
        language?: ConsoleLanguage;
        /** The kernel's prompt, if not the usual one ("Browse[1]>"). */
        prompt?: string;
        /** VS Code's auto-closing settings (brackets and quotes). */
        pairs?: PairSettings;
    }

    let {
        history,
        disabled = false,
        complete,
        onSubmit,
        onInterrupt,
        onClear,
        onDraft,
        initial = '',
        language = 'r',
        prompt,
        pairs = defaultPairSettings,
    }: Props = $props();

    // The textarea holds what is typed; code follows it (oninput), and the code below
    // changes both together (setValue). No bind:value: its render effect writes code
    // back into the textarea, and when it ran with code a step behind (machine-speed
    // typing while state messages arrive) it wiped the line's first character
    // (krarkode-cfa7964-F1).
    let code = $state(initial);
    let textarea: HTMLTextAreaElement;

    function setValue(value: string): void {
        textarea.value = value;
        code = value;
    }

    onMount(() => {
        textarea.value = code;
    });
    let historyIndex = $state(-1);
    let draft = '';
    let completions = $state<CompletionItem[]>([]);
    let selected = $state(0);
    // Where the list opens. The Console is a webview: nothing in it can draw outside
    // its frame, so the list opens on the side of the input with more room (below, in
    // a new session whose input is near the top), at most as tall as that room, as
    // VS Code's own suggest widget does.
    let below = $state(false);
    let listMax = $state(0);

    function placeList(): void {
        const rect = textarea.getBoundingClientRect();
        const above = rect.top;
        const under = window.innerHeight - rect.bottom;
        below = under > above;
        listMax = Math.max(48, (below ? under : above) - 8);
    }

    const lines = $derived(code.split('\n'));

    export function focus(): void {
        textarea?.focus();
    }

    export function setCode(value: string): void {
        setValue(value);
        historyIndex = -1;
        void tick().then(() => {
            textarea.selectionStart = textarea.selectionEnd = code.length;
            textarea.focus();
        });
    }

    $effect(() => {
        onDraft?.(code);
    });

    function setCursor(pos: number): void {
        void tick().then(() => {
            textarea.selectionStart = textarea.selectionEnd = pos;
        });
    }

    function insert(text: string): void {
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        // Through the textarea itself, so the caret is right at once (keys typed
        // next land after it) and undo works.
        textarea.setRangeText(text, start, end, 'end');
        code = textarea.value;
    }

    /** An auto-closing pair's edit, through the textarea itself (only the part that changed). */
    function applyPair(edit: PairEdit): void {
        const old = textarea.value;
        let head = 0;
        while (head < old.length && head < edit.code.length && old[head] === edit.code[head]) {
            head++;
        }
        let tail = 0;
        while (
            tail < old.length - head &&
            tail < edit.code.length - head &&
            old[old.length - 1 - tail] === edit.code[edit.code.length - 1 - tail]
        ) {
            tail++;
        }
        if (old !== edit.code) {
            textarea.setRangeText(edit.code.slice(head, edit.code.length - tail), head, old.length - tail);
        }
        textarea.setSelectionRange(edit.start, edit.end);
        code = textarea.value;
    }

    function newlineWithIndent(): void {
        const before = code.slice(0, textarea.selectionStart);
        const line = before.slice(before.lastIndexOf('\n') + 1);
        let indent = /^\s*/.exec(line)?.[0] ?? '';
        if (language === 'python') {
            indent = pythonIndentAfter(line);
        } else if (/[{([]\s*$/.test(line)) {
            indent += '  ';
        }
        insert('\n' + indent);
    }

    function submit(): void {
        if (code.trim() === '') {
            return;
        }
        const atEnd = code.slice(textarea.selectionStart).trim() === '';
        if (atEnd && isIncomplete(code, language)) {
            newlineWithIndent();
            return;
        }
        onSubmit(code);
        setValue('');
        historyIndex = -1;
        draft = '';
    }

    function historyMove(delta: number): boolean {
        if (history.length === 0) {
            return false;
        }
        const current = historyIndex === -1 ? history.length : historyIndex;
        const next = current + delta;
        if (next < 0 || next > history.length) {
            return false;
        }
        if (historyIndex === -1) {
            draft = code;
        }
        historyIndex = next === history.length ? -1 : next;
        setValue(historyIndex === -1 ? draft : history[historyIndex]);
        setCursor(delta < 0 ? code.indexOf('\n') === -1 ? code.length : code.indexOf('\n') : code.length);
        return true;
    }

    async function requestCompletion(): Promise<void> {
        const cursor = textarea.selectionStart;
        const items = await complete(code, cursor);
        if (items.length === 1) {
            accept(items[0]);
        } else {
            if (items.length > 0) {
                placeList();
            }
            completions = items;
            selected = 0;
        }
    }

    function accept(item: CompletionItem): void {
        setValue(code.slice(0, item.start) + item.value + code.slice(item.end));
        let pos = item.start + item.value.length;
        if (item.value.endsWith('()')) {
            pos -= 1;
        }
        completions = [];
        setCursor(pos);
    }

    function onKeydown(event: KeyboardEvent): void {
        if (completions.length > 0) {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                selected = (selected + (event.key === 'ArrowDown' ? 1 : -1) + completions.length) % completions.length;
                return;
            }
            if (event.key === 'Enter' || event.key === 'Tab') {
                event.preventDefault();
                accept(completions[selected]);
                return;
            }
            completions = [];
            if (event.key === 'Escape') {
                event.preventDefault();
                return;
            }
        }
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing) {
            const edit =
                event.key === 'Backspace'
                    ? deletePair(code, start, end, language, pairs)
                    : event.key.length === 1
                      ? typePair(code, start, end, event.key, language, pairs)
                      : undefined;
            if (edit) {
                event.preventDefault();
                applyPair(edit);
                return;
            }
        }
        if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
            event.preventDefault();
            submit();
        } else if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey) {
            event.preventDefault();
            const before = code.slice(0, start);
            const line = before.slice(before.lastIndexOf('\n') + 1);
            if (line.trim() === '' || start !== end) {
                insert('  ');
            } else {
                void requestCompletion();
            }
        } else if (event.key === 'ArrowUp' && !event.shiftKey && !code.slice(0, start).includes('\n')) {
            if (historyMove(-1)) {
                event.preventDefault();
            }
        } else if (event.key === 'ArrowDown' && !event.shiftKey && !code.slice(end).includes('\n')) {
            if (historyMove(1)) {
                event.preventDefault();
            }
        } else if (event.key === 'c' && event.ctrlKey && !event.shiftKey && start === end) {
            if (!window.getSelection()?.toString()) {
                event.preventDefault();
                onInterrupt();
            }
        } else if (event.key === '}' && start === end && language === 'r') {
            // A closing brace on a line of its own steps back one indent.
            const before = code.slice(0, start);
            const line = before.slice(before.lastIndexOf('\n') + 1);
            if (line.length >= 2 && line.trim() === '') {
                event.preventDefault();
                textarea.setRangeText('}', start - 2, start, 'end');
                code = textarea.value;
            }
        } else if (event.key === 'l' && event.ctrlKey) {
            event.preventDefault();
            onClear();
        } else if (event.key === 'Escape') {
            if (code) {
                event.preventDefault();
                setValue('');
                historyIndex = -1;
            }
        }
    }
</script>

<div class="input-row">
    <div class="gutter" aria-hidden="true" style:width={promptWidth(language, prompt)}>
        {#each lines as _, i (i)}<div>{promptFor(language, i, prompt)}</div>{/each}
    </div>
    <div class="editor">
        <pre class="highlight" aria-hidden="true"><CodeText {code} {language} /><br /></pre>
        <textarea
            bind:this={textarea}
            oninput={() => (code = textarea.value)}
            onkeydown={onKeydown}
            onblur={() => (completions = [])}
            spellcheck="false"
            autocomplete="off"
            autocapitalize="off"
            aria-label={language === 'python' ? 'Python console input' : 'R console input'}
            {disabled}
        ></textarea>
        {#if completions.length > 0}
            <ul class="completions" class:below role="listbox" style:max-height="min(14em, {listMax}px)">
                {#each completions as item, i (i)}
                    <li
                        role="option"
                        aria-selected={i === selected}
                        class:selected={i === selected}
                        onmousedown={(e) => {
                            e.preventDefault();
                            accept(item);
                        }}
                    >
                        <span class="value">{item.value}</span>
                        {#if item.description}<span class="description">{item.description}</span>{/if}
                    </li>
                {/each}
            </ul>
        {/if}
    </div>
</div>

<style>
    .input-row {
        display: flex;
        align-items: flex-start;
    }
    .gutter {
        flex: none;
        width: 2ch;
        color: var(--console-prompt);
        user-select: none;
    }
    .editor {
        position: relative;
        flex: 1;
        min-width: 0;
    }
    .highlight,
    textarea {
        margin: 0;
        padding: 0;
        border: 0;
        font: inherit;
        line-height: inherit;
        letter-spacing: inherit;
        white-space: pre-wrap;
        word-break: break-word;
        tab-size: 2;
    }
    .highlight {
        pointer-events: none;
        min-height: 1lh;
    }
    textarea {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        resize: none;
        overflow: hidden;
        background: transparent;
        color: transparent;
        caret-color: var(--console-fg);
        outline: none;
    }
    textarea::selection {
        background: var(--vscode-editor-selectionBackground);
        color: transparent;
    }
    .completions {
        position: absolute;
        left: 0;
        bottom: 100%;
        z-index: 10;
        margin: 0 0 2px;
        padding: 2px 0;
        list-style: none;
        max-height: 14em;
        min-width: 16em;
        max-width: 90%;
        overflow-y: auto;
        background: var(--vscode-editorSuggestWidget-background);
        color: var(--vscode-editorSuggestWidget-foreground);
        border: 1px solid var(--vscode-editorSuggestWidget-border);
        box-shadow: 0 2px 8px var(--vscode-widget-shadow);
    }
    .completions.below {
        bottom: auto;
        top: 100%;
        margin: 2px 0 0;
    }
    .completions li {
        display: flex;
        gap: 1em;
        justify-content: space-between;
        padding: 0 6px;
        cursor: pointer;
        white-space: nowrap;
    }
    .completions li.selected {
        background: var(--vscode-editorSuggestWidget-selectedBackground);
        color: var(--vscode-editorSuggestWidget-selectedForeground);
    }
    .description {
        color: var(--vscode-descriptionForeground);
        overflow: hidden;
        text-overflow: ellipsis;
    }
</style>
