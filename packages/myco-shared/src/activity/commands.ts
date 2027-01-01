/**
 * Which programs a command line starts, and with which words. Names no tool. Only a program at the start of a command
 * counts: never a name in quoted text, a here-document or a comment. What can not be read with certainty is left out.
 */

/** A program by its own name, without the folder it is in, and the words after it. */
export interface StartedProgram { program: string; args: readonly string[] }

/** The programs a command line starts, and whether all of it was read. */
export interface CommandLine { programs: readonly StartedProgram[]; whole: boolean }

/** The most substitutions and shells inside one another that are read. */
const DEPTH = 8;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
/** An option that takes the word after it, and the one that takes the line to run. */
const SHELL_OPTION = /^[-+][a-z]*o$/, SHELL_LINE = /^-[a-z]*c$/;
/** A document's end with a mark in it: the lines of such a document are as they stand. */
const LITERAL_END = /^[ \t]*[^\s;&|<>]*['"\\]/;
/** Words that stand before the command they start. */
const LEADS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'time', 'nohup', 'exec', 'command', 'env', 'sudo']);
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
const REDIRECTION = /^(?:&>>?|<<<|<<-?|<>|>>|>\||[<>]&|[<>])/;

const BACKQUOTED = /`(?:[^`\\]|\\[^])*`/y;

class Unreadable extends Error {}

class CommandReader {
  private at = 0;
  constructor(private readonly text: string, private readonly depth: number) {}

  /** Adds every program started up to the end, or up to the `)` that closes what `closing` opened. */
  read(found: StartedProgram[], closing = 0): void {
    if (this.depth + closing > DEPTH) throw new Unreadable();
    const { text } = this;
    let words: string[] = [], word: string | null = null;
    /** Whether the words are those of a `[[ … ]]`, where `&`, `|`, `<` and `(` start nothing. */
    let testing = false;
    let documents: { end: string; tabs: boolean; literal: boolean }[] = [];
    let literal = false;
    /** How many cases are open, and whether the words are a pattern of the last one. */
    let cases = 0, pattern = false;
    /** What the next word is for, where it is no word of the command. */
    let next: 'target' | 'document' | 'tabbed document' | null = null;
    const add = (part: string) => { word = (word ?? '') + part; };
    const endWord = () => {
      if (word === null) return;
      if (next === null) {
        words.push(word);
        const lead = words.slice(0, -3).every((each) => LEADS.has(each));
        if (word === '[[') testing = true;
        else if (word === ']]') testing = false;
        else if (word === 'esac' && words.length === 1 && cases > 0) { cases -= 1; pattern = false; words = []; }
        else if (pattern) words = [];
        else if (word === 'in' && words.at(-3) === 'case' && lead) { cases += 1; pattern = true; words = []; }
      }
      else if (next !== 'target') documents.push({ end: word, tabs: next === 'tabbed document', literal });
      word = null; next = null;
    };
    const endCommand = () => { endWord(); this.started(words, found); words = []; testing = false; };
    while (this.at < text.length) {
      const c = text[this.at]!, after = text[this.at + 1];
      if (c === '\\') { if (after !== '\n') add(after ?? ''); this.at += 2; }
      else if (c === "'") add(this.upTo("'"));
      else if (c === '"') add(this.quoted(found, closing));
      else if (c === '`') add(this.backquoted(found, closing));
      else if (c === '$' && after !== undefined && `'({`.includes(after)) add(this.expansion(found, closing));
      else if (c === '#' && word === null) this.at = this.lineEnd();
      else if (c === '\n') {
        endCommand();
        this.at += 1;
        for (const document of documents) this.skipDocument(document);
        documents = [];
      } else if (/\s/.test(c)) { endWord(); this.at += 1; }
      else if (testing && word !== ']]') { add(c); this.at += 1; }
      else if (c === '<' || c === '>' || (c === '&' && after === '>')) {
        if (word !== null && /^\d+$/.test(word)) word = null;
        endWord();
        if (after === '(') { this.at += 2; this.read(found, closing + 1); add('<()'); continue; }
        const [operator] = REDIRECTION.exec(text.slice(this.at, this.at + 3))!;
        this.at += operator.length;
        next = operator === '<<' ? 'document' : operator === '<<-' ? 'tabbed document' : 'target';
        literal = LITERAL_END.test(text.slice(this.at, this.at + 200));
      } else if (c === ';' || c === '&' || c === '|') {
        endCommand();
        this.at += 1;
        if (c === ';' && cases > 0 && /^(?:;&?|&)/.test(text.slice(this.at, this.at + 2))) { this.at += 1; pattern = true; }
      } else if (pattern && word === null && c === '(') this.at += 1;
      else if (pattern && c === ')') { this.at += 1; word = null; words = []; pattern = false; }
      else if (c === '(' && after === '(' && word === null) this.skipSum();
      else if (c === '(') {
        this.at += 1;
        if (word !== null && ASSIGNMENT.test(word)) { this.read([], closing + 1); add('()'); }
        else if (word === null && words.every((lead) => LEADS.has(lead))) { words = []; this.read(found, closing + 1); }
        else if (text[this.at] === ')') { this.at += 1; word = null; words = []; testing = false; }
        else throw new Unreadable();
      } else if (c === ')') {
        this.at += 1;
        if (closing > 0) { endCommand(); return; }
        word = null; words = []; testing = false;
      } else { add(c); this.at += 1; }
    }
    if (closing > 0) throw new Unreadable();
    endCommand();
  }

  private started(words: readonly string[], found: StartedProgram[]): void {
    let first = 0;
    while (first < words.length && (ASSIGNMENT.test(words[first]!) || LEADS.has(words[first]!) && !words[first + 1]?.startsWith('-'))) first += 1;
    if (first === words.length) return;
    const program = words[first]!.replace(/^.*\//, ''), args = words.slice(first + 1);
    let option = 0;
    while (/^[-+]/.test(args[option] ?? '') && !SHELL_LINE.test(args[option]!)) option += SHELL_OPTION.test(args[option]!) ? 2 : 1;
    const script = SHELLS.has(program) && SHELL_LINE.test(args[option] ?? '') ? args[option + 1] : undefined;
    if (script === undefined) found.push({ program, args });
    else new CommandReader(script, this.depth + 1).read(found);
  }

  private lineEnd(): number {
    const end = this.text.indexOf('\n', this.at);
    return end === -1 ? this.text.length : end;
  }

  /** The text between the mark here and the next `mark`. */
  private upTo(mark: string): string {
    const start = this.at + 1, end = this.text.indexOf(mark, start);
    if (end === -1) throw new Unreadable();
    this.at = end + 1;
    return this.text.slice(start, end);
  }

  private quoted(found: StartedProgram[], closing: number): string {
    let value = '';
    for (this.at += 1; this.at < this.text.length;) {
      const c = this.text[this.at]!;
      if (c === '"') { this.at += 1; return value; }
      if (c === '\\') { value += this.text[this.at + 1] ?? ''; this.at += 2; }
      else if (c === '`') value += this.backquoted(found, closing);
      else if (c === '$' && this.text[this.at + 1] === '(') value += this.expansion(found, closing);
      else { value += c; this.at += 1; }
    }
    throw new Unreadable();
  }

  /** Commands between back quotes, which are read as `$( … )` is. */
  private backquoted(found: StartedProgram[], closing: number): string {
    BACKQUOTED.lastIndex = this.at;
    const [quoted] = BACKQUOTED.exec(this.text) ?? [];
    if (quoted === undefined) throw new Unreadable();
    this.at += quoted.length;
    new CommandReader(quoted.slice(1, -1).replace(/\\([`\\$])/g, '$1'), this.depth + closing + 1).read(found);
    return '$()';
  }

  /** What a `$` opens: a quoted text, a variable, a sum, or commands, which are read. */
  private expansion(found: StartedProgram[], closing: number): string {
    this.at += 1;
    if (this.text[this.at] === "'") {
      const [quoted] = /^'(?:[^'\\]|\\[^])*'/.exec(this.text.slice(this.at)) ?? [];
      if (quoted === undefined) throw new Unreadable();
      this.at += quoted.length;
      return quoted.slice(1, -1);
    }
    if (this.text[this.at] === '{') return `\${${this.upTo('}')}}`;
    if (this.text[this.at + 1] === '(') this.skipSum();
    else {
      this.at += 1;
      this.read(found, closing + 1);
    }
    return '$()';
  }

  private skipSum(): void {
    const end = this.text.indexOf('))', this.at);
    if (end === -1) throw new Unreadable();
    this.at = end + 2;
  }

  private skipDocument({ end, tabs, literal }: { end: string; tabs: boolean; literal: boolean }): void {
    let continued = false;
    while (this.at < this.text.length) {
      const stop = this.lineEnd(), line = this.text.slice(this.at, stop);
      this.at = stop + 1;
      if (!continued && (tabs ? line.replace(/^\t+/, '') : line) === end) return;
      continued = !literal && /(?:^|[^\\])(?:\\\\)*\\$/.test(line);
    }
    throw new Unreadable();
  }
}

/** The programs `command` starts, in the order they are read. A harness records a command as text, or as the words a program is started with. */
export function startedPrograms(command: unknown): CommandLine {
  const found: StartedProgram[] = [];
  const text = typeof command === 'string' ? command
    : Array.isArray(command) && command.every((word) => typeof word === 'string') ? command.map((word) => `'${word.replaceAll("'", `'\\''`)}'`).join(' ') : null;
  if (text === null) return { programs: [], whole: false };
  try {
    new CommandReader(text, 0).read(found);
    return { programs: found, whole: true };
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error;
    return { programs: found, whole: false };
  }
}
