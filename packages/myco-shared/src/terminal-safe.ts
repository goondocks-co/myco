/** Control characters, which move a cursor or start an escape, and the line and paragraph separators. */
const CONTROLS = /[\p{Cc}\u2028\u2029]/gu;
/** Characters that show nothing and can reverse or hide the text around them. The two joiners stay: they shape Persian words and joined emoji. */
const INVISIBLE = /(?![\u200C\u200D])\p{Cf}/gu;

/** Text from elsewhere as a terminal may print it: nothing in it moves, colours or hides anything. `lines` keeps its line breaks. */
export function terminalSafe(text: string, options: { lines?: boolean } = {}): string {
  const line = (part: string) => part.replace(INVISIBLE, '').replace(CONTROLS, ' ');
  return options.lines ? text.replace(/\r\n?/g, '\n').split('\n').map(line).join('\n') : line(text);
}
