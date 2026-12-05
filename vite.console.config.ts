import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import sveltePreprocess from 'svelte-preprocess';

export default defineConfig({
    define: {
        'process.env.NODE_ENV': JSON.stringify('production'),
    },
    plugins: [
        svelte({
            preprocess: sveltePreprocess({ typescript: { tsconfigFile: './tsconfig.webview.json' } }),
            compilerOptions: {
                css: 'injected',
            },
        }),
    ],
    build: {
        lib: {
            entry: 'src/html/console/main.ts',
            formats: ['iife'],
            name: 'Console',
            fileName: () => 'console.js',
        },
        outDir: 'dist/html/console',
        sourcemap: false,
        minify: true,
        rollupOptions: {
            output: {
                assetFileNames: (assetInfo) => {
                    if (assetInfo.name?.endsWith('.css')) {
                        return 'console.css';
                    }
                    return 'assets/[name]-[hash][extname]';
                },
            },
        },
    },
});
