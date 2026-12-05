<script lang="ts">
    import { parseAnsi, styleCss } from './ansi';

    let { text, className = '' }: { text: string; className?: string } = $props();
    const segments = $derived(parseAnsi(text).segments);
</script>

<pre class="ansi {className}">{#each segments as segment, i (i)}{#if Object.keys(segment.style).length === 0}{segment.text}{:else}<span style={styleCss(segment.style)}>{segment.text}</span>{/if}{/each}</pre>

<style>
    .ansi {
        margin: 0;
        font: inherit;
        white-space: pre-wrap;
        word-break: break-word;
    }
</style>
