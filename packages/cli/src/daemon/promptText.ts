/**
 * Phone prompts are text for the agent's prompt box, never keystrokes: a
 * newline would submit early, Esc or Ctrl-C would drive the agent's menus.
 * Line breaks and tabs become spaces; every other control byte (C0, DEL, C1) is dropped.
 */
export function sanitizePrompt(text: string): string {
  return text.replace(/\r\n|[\r\n\t]/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}
