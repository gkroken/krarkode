// Answering the kernel's input_request in the console: `readline()`, `menu()`, and
// password prompts (askpass), which the kernel sends on the stdin channel while code
// runs.
//
// The line is read with the terminal in raw mode, so a password isn't echoed, and so
// the console can stop reading when the kernel no longer waits for it (an interrupt
// from elsewhere, or R finishing): a line typed after that must not be sent, or the
// kernel would take it as the answer to its next question. Ctrl+C interrupts R, as at
// any other time while code runs.

use std::io::Write;
use std::time::Duration;

use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use crossterm::terminal;

use super::output::ConsoleUiEvent;

/// How a prompt ended.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum InputOutcome {
    /// The user's answer.
    Answer(String),
    /// The kernel stopped waiting (the user pressed Ctrl+C, or R was interrupted or
    /// finished another way).
    Cancelled,
    /// An event the caller must handle (the execution ended, the kernel went away),
    /// which also ends the prompt.
    Event(ConsoleUiEvent),
}

/// One key's effect on the line being typed.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum KeyAction {
    Insert(char),
    Backspace,
    Submit,
    Interrupt,
    Ignore,
}

pub(crate) fn key_action(key: &KeyEvent) -> KeyAction {
    if key.kind == KeyEventKind::Release {
        return KeyAction::Ignore;
    }
    match key.code {
        KeyCode::Char('c') | KeyCode::Char('d') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            KeyAction::Interrupt
        }
        KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => KeyAction::Insert(c),
        KeyCode::Backspace => KeyAction::Backspace,
        KeyCode::Enter => KeyAction::Submit,
        _ => KeyAction::Ignore,
    }
}

/// Raw mode for as long as this lives.
struct RawMode;

impl RawMode {
    fn enable() -> std::io::Result<Self> {
        terminal::enable_raw_mode()?;
        Ok(Self)
    }
}

impl Drop for RawMode {
    fn drop(&mut self) {
        let _ = terminal::disable_raw_mode();
    }
}

/// Prints text while in raw mode, where "\n" alone doesn't return the cursor.
fn print_raw(text: &str) {
    print!("{}", text.replace("\r\n", "\n").replace('\n', "\r\n"));
    let _ = std::io::stdout().flush();
}

/// Reads the answer to one input_request. `next_event` polls the kernel loop's
/// events without blocking (None: nothing yet). `interrupt` interrupts R.
pub(crate) fn read_input(
    prompt: &str,
    password: bool,
    mut next_event: impl FnMut() -> Option<ConsoleUiEvent>,
    interrupt: impl Fn(),
) -> InputOutcome {
    let Ok(_raw) = RawMode::enable() else {
        return read_input_cooked(prompt);
    };
    print_raw(prompt);
    let mut line = String::new();
    loop {
        // The kernel's side first: it may have stopped waiting.
        while let Some(event) = next_event() {
            match event {
                ConsoleUiEvent::Output(text) => {
                    // Output while asking (rare): show it, then the prompt again.
                    print_raw("\n");
                    print_raw(&text);
                    print_raw(prompt);
                    if !password {
                        print_raw(&line);
                    }
                }
                ConsoleUiEvent::InputCancelled => {
                    print_raw("\n");
                    return InputOutcome::Cancelled;
                }
                ConsoleUiEvent::PromptChanged { .. } | ConsoleUiEvent::Notebook(_) => {}
                other => {
                    print_raw("\n");
                    return InputOutcome::Event(other);
                }
            }
        }
        match event::poll(Duration::from_millis(50)) {
            Ok(true) => {}
            Ok(false) => continue,
            Err(_) => return InputOutcome::Answer(line),
        }
        let Ok(Event::Key(key)) = event::read() else {
            continue;
        };
        match key_action(&key) {
            KeyAction::Insert(c) => {
                line.push(c);
                if !password {
                    print_raw(&c.to_string());
                }
            }
            KeyAction::Backspace => {
                if line.pop().is_some() && !password {
                    print_raw("\u{8} \u{8}");
                }
            }
            KeyAction::Submit => {
                print_raw("\n");
                return InputOutcome::Answer(line);
            }
            KeyAction::Interrupt => {
                print_raw("^C\n");
                interrupt();
                return InputOutcome::Cancelled;
            }
            KeyAction::Ignore => {}
        }
    }
}

/// Without a terminal (raw mode unavailable): a plain line from stdin.
fn read_input_cooked(prompt: &str) -> InputOutcome {
    print!("{prompt}");
    let _ = std::io::stdout().flush();
    let mut line = String::new();
    match std::io::stdin().read_line(&mut line) {
        Ok(_) => InputOutcome::Answer(line.trim_end_matches(['\r', '\n']).to_string()),
        Err(_) => InputOutcome::Cancelled,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(code: KeyCode, modifiers: KeyModifiers) -> KeyEvent {
        KeyEvent::new(code, modifiers)
    }

    #[test]
    fn typing_inserts_characters() {
        assert_eq!(key_action(&key(KeyCode::Char('x'), KeyModifiers::NONE)), KeyAction::Insert('x'));
        assert_eq!(key_action(&key(KeyCode::Char('X'), KeyModifiers::SHIFT)), KeyAction::Insert('X'));
    }

    #[test]
    fn control_c_and_d_interrupt() {
        assert_eq!(key_action(&key(KeyCode::Char('c'), KeyModifiers::CONTROL)), KeyAction::Interrupt);
        assert_eq!(key_action(&key(KeyCode::Char('d'), KeyModifiers::CONTROL)), KeyAction::Interrupt);
    }

    #[test]
    fn enter_submits_and_backspace_deletes() {
        assert_eq!(key_action(&key(KeyCode::Enter, KeyModifiers::NONE)), KeyAction::Submit);
        assert_eq!(key_action(&key(KeyCode::Backspace, KeyModifiers::NONE)), KeyAction::Backspace);
    }

    #[test]
    fn other_control_keys_are_ignored() {
        assert_eq!(key_action(&key(KeyCode::Char('a'), KeyModifiers::CONTROL)), KeyAction::Ignore);
        assert_eq!(key_action(&key(KeyCode::Left, KeyModifiers::NONE)), KeyAction::Ignore);
    }
}
