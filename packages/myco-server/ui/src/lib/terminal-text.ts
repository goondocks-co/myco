/** A terminal's control sequences: colours and cursor moves, whole or cut short at the end, titles and links, character sets. */
const TERMINAL_CODES = /\u001b(?:\[[0-?]*[ -/]*(?:[@-~]|$)|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[()][ -~]|[@-Z\\^_=>78]|$)/g;
/** The same control bytes as a structured result spells them: `\u001b`, never a backslash the text itself holds. */
const SPELLED_CONTROL = /(?<!\\)\\u00(1b|07)/gi;

/** What a program printed, as a person reads it: without the codes that colour it in a terminal. */
export function withoutTerminalCodes(text: string): string {
  const structured = /^\s*[[{]/.test(text);
  return (structured ? text.replace(SPELLED_CONTROL, (_, code: string) => String.fromCharCode(parseInt(code, 16))) : text).replace(TERMINAL_CODES, '');
}
