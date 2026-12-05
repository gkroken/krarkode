<script lang="ts">
    import { tokenize } from './highlight';

    let { code }: { code: string } = $props();
    const tokens = $derived(tokenize(code));
</script>

{#each tokens as token, i (i)}{#if token.kind === 'text'}{token.text}{:else}<span class="tok-{token.kind}">{token.text}</span>{/if}{/each}

<style>
    :global(.tok-keyword) {
        color: var(--vscode-symbolIcon-keywordForeground, var(--vscode-debugTokenExpression-name));
    }
    :global(.tok-constant) {
        color: var(--vscode-debugTokenExpression-boolean);
    }
    :global(.tok-string) {
        color: var(--vscode-debugTokenExpression-string);
    }
    :global(.tok-number) {
        color: var(--vscode-debugTokenExpression-number);
    }
    :global(.tok-comment) {
        color: var(--vscode-descriptionForeground);
        font-style: italic;
    }
    :global(.tok-operator) {
        color: var(--vscode-symbolIcon-operatorForeground, inherit);
    }
    :global(.tok-function) {
        color: var(--vscode-symbolIcon-functionForeground);
    }
</style>
