/** The longest name a machine or a person takes, in characters. */
export const DISPLAY_NAME_MAX = 64;

/** Control, format, surrogate, private-use and unassigned code points, and line and paragraph separators. */
const UNPRINTABLE = /[\p{C}\p{Zl}\p{Zp}]/u;
/** More combining marks in a row than any script writes on one letter. */
const STACKED_MARKS = /\p{M}{5,}/u;

/** A name someone gives a machine or a person: 1 to 64 characters once trimmed, every one printable, with no more than four marks on a letter. */
export function displayName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  const length = [...name].length;
  if (length === 0 || length > DISPLAY_NAME_MAX || UNPRINTABLE.test(name) || STACKED_MARKS.test(name)) return null;
  return name;
}
