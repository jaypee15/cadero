/**
 * Right after a dialog closes, a phone prompt's Enter or digit could answer the next one, so
 * prompts are held back this long after a dialog leaves the screen.
 */
export const PROMPT_HOLD_MS = 2000;

/** Prompts in line per session (the one being delivered included); more are refused. */
export const PROMPT_QUEUE_MAX = 4;

/** How long a phone prompt waits for the session's screen to catch up with its output. */
export const PROMPT_SETTLE_MS = 1000;

/**
 * Phone prompts are text for the agent's prompt box, never keystrokes: a
 * newline would submit early, Esc or Ctrl-C would drive the agent's menus.
 * Line breaks and tabs become spaces; every other control byte (C0, DEL, C1) is dropped.
 */
export function sanitizePrompt(text: string): string {
  return text.replace(/\r\n|[\r\n\t]/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}
