<script lang="ts">
    import { plotStore } from './stores';

    let {
        sendCommand,
    }: {
        sendCommand: (cmd: string) => void;
    } = $props();
</script>

<!-- Icon buttons, as in VS Code's own view toolbars: it fits a narrow side bar. -->
<div class="toolbar">
    <div class="toolbar-group">
        <button onclick={() => sendCommand('previous')} disabled={!plotStore.hasPrevious} title="Previous plot (Left Arrow)" aria-label="Previous plot">
            <span class="codicon codicon-arrow-left"></span>
        </button>
        <span class="nav-info">{plotStore.navText}</span>
        <button onclick={() => sendCommand('next')} disabled={!plotStore.hasNext} title="Next plot (Right Arrow)" aria-label="Next plot">
            <span class="codicon codicon-arrow-right"></span>
        </button>
    </div>
    <div class="toolbar-group">
        <button onclick={() => sendCommand('zoomOut')} title="Zoom out (-)" aria-label="Zoom out">
            <span class="codicon codicon-zoom-out"></span>
        </button>
        <button class="text" onclick={() => sendCommand('zoomReset')} title="Reset zoom to 100%" aria-label="Reset zoom">{plotStore.zoomText}</button>
        <button onclick={() => sendCommand('zoomIn')} title="Zoom in (+)" aria-label="Zoom in">
            <span class="codicon codicon-zoom-in"></span>
        </button>
    </div>
    <div class="spacer"></div>
    <div class="toolbar-group">
        <button onclick={() => sendCommand('toggleLayout')} title="Thumbnails: {plotStore.layout} (click to change)" aria-label="Change thumbnail layout">
            <span class="codicon codicon-layout"></span>
        </button>
        <button class:active={plotStore.fullWindow} onclick={() => sendCommand('toggleFullWindow')} title="Plot only, no thumbnails (Esc to exit)" aria-label="Plot only">
            <span class="codicon codicon-screen-full"></span>
        </button>
        <button onclick={() => sendCommand('save')} title="Save plot to file" aria-label="Save plot">
            <span class="codicon codicon-save"></span>
        </button>
        <button onclick={() => sendCommand('clear')} title="Clear all plots" aria-label="Clear all plots">
            <span class="codicon codicon-clear-all"></span>
        </button>
    </div>
</div>

<style>
    .toolbar {
        display: flex;
        align-items: center;
        gap: 4px;
        padding: 2px 6px;
        background: var(--vscode-sideBar-background, var(--vscode-editor-background));
        flex-wrap: wrap;
        position: sticky;
        top: 0;
        z-index: 10;
        flex-shrink: 0;
        border-bottom: 1px solid var(--vscode-sideBarSectionHeader-border, transparent);
    }

    .toolbar-group {
        display: flex;
        align-items: center;
        gap: 1px;
    }

    .spacer {
        flex: 1;
    }

    .toolbar button {
        display: flex;
        align-items: center;
        justify-content: center;
        min-width: 22px;
        height: 22px;
        padding: 0 3px;
        border: none;
        border-radius: 4px;
        background: transparent;
        color: var(--vscode-icon-foreground);
        cursor: pointer;
        font-size: 0.85em;
    }

    .toolbar button:hover:not(:disabled) {
        background: var(--vscode-toolbar-hoverBackground);
    }

    .toolbar button:focus-visible {
        outline: 1px solid var(--vscode-focusBorder);
    }

    .toolbar button:disabled {
        opacity: 0.4;
        cursor: default;
    }

    .toolbar button.active {
        background: var(--vscode-toolbar-activeBackground, var(--vscode-toolbar-hoverBackground));
    }

    .nav-info {
        font-size: 0.85em;
        min-width: 3em;
        text-align: center;
        color: var(--vscode-descriptionForeground);
    }
</style>
