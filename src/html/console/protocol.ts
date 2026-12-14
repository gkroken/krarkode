// Messages between the Console view (this webview) and the extension
// (src/console/consoleView.ts). Shared by both sides.

import type { PairSettings } from './pairs';

/** One entry in a session's transcript. */
export type TranscriptItem =
    /** prompt: the kernel's prompt when the code was run, if not the usual one. */
    | { kind: 'input'; code: string; prompt?: string }
    | { kind: 'output'; text: string }
    | { kind: 'prompt'; prompt: string; password: boolean; answer?: string; state: 'open' | 'answered' | 'cancelled' }
    | { kind: 'info'; text: string; tone?: 'error' | 'muted' };

export type SessionStatus = 'starting' | 'idle' | 'busy' | 'exited';

/** A change to the active session's transcript. */
export type TranscriptOp =
    | { op: 'push'; item: TranscriptItem }
    /** Appends text to the last item, which is an output. */
    | { op: 'extend'; text: string }
    /** Replaces the item at index (a prompt that was answered or cancelled). */
    | { op: 'set'; index: number; item: TranscriptItem }
    | { op: 'clear' };

export interface CompletionItem {
    value: string;
    description?: string | null;
    /** UTF-16 offsets into the code that the completion replaces. */
    start: number;
    end: number;
}

/** Extension → webview. */
export type ToView =
    | {
          type: 'state';
          /** id: the session's name (folder, kernel); label: what it is called. */
          sessions: Array<{ id: string; label: string; language: 'r' | 'python' }>;
          active: string | undefined;
          /** The active session's language: input highlighting and line completeness. */
          language: 'r' | 'python' | undefined;
          status: SessionStatus | undefined;
          /** e.g. "R 4.5.3" */
          version: string | undefined;
          queued: number;
          /** The kernel's current prompt, if not the usual one ("Browse[1]>"). */
          prompt?: string;
          /** Nothing has been typed in the active session yet (it was just started). */
          fresh?: boolean;
          /** VS Code's auto-closing settings for the active session's language. */
          pairs?: PairSettings;
      }
    | { type: 'transcript'; session: string; items: TranscriptItem[] }
    | { type: 'ops'; session: string; ops: TranscriptOp[] }
    | { type: 'completions'; id: number; items: CompletionItem[] }
    | { type: 'focusInput' }
    /** Puts code in the input, as if typed (not run). */
    | { type: 'setInput'; code: string };

/** Webview → extension. */
export type FromView =
    | { type: 'ready' }
    | { type: 'execute'; code: string }
    | { type: 'inputReply'; value: string }
    | { type: 'interrupt' }
    | { type: 'complete'; id: number; code: string; cursor: number }
    | { type: 'selectSession'; name: string }
    | { type: 'newSession' }
    | { type: 'restart' }
    | { type: 'stop' }
    | { type: 'rename' }
    | { type: 'clear' };
