/** A minted token carries an unpadded base64url random part. */
const TOKEN_BYTES = 32;
const TOKEN_CHARS = Math.ceil(TOKEN_BYTES * 4 / 3);
function token(prefix: string) {
  return {
    prefix, bytes: TOKEN_BYTES,
    format: (random: string) => prefix + random,
    pattern: new RegExp('^' + prefix + '[A-Za-z0-9_-]{' + TOKEN_CHARS + '}$'),
  };
}

export const MYCO_TOKENS = {
  grant: token('mycoext_'),
  runner: token('mycorun_'),
  telemetry: token('mycootel_'),
} as const;

export const SUBSCRIPTION_TOKEN_PREFIX = 'sk-ant-oat';
const ALNUM = '[A-Za-z0-9]';
const BASE64URL = '[A-Za-z0-9_-]';
const SLACK = '[A-Za-z0-9-]';
const BASE64 = '[A-Za-z0-9+/]';
const TOKEN_FLOOR = 40;
type KeyOptions = { retainBody?: boolean; tail?: string; reject?: RegExp };
const PREFIXES: readonly [prefix: string, body: string, floor: number, options?: KeyOptions][] = [
  ['sk_live_', ALNUM, 20], ['rk_live_', ALNUM, 20], ['sk_test_', ALNUM, 20], ['rk_test_', ALNUM, 20],
  ['whsec_', BASE64, 20, { retainBody: true, tail: '=*' }],
  ['xoxa-', SLACK, 12], ['xoxb-', SLACK, 12], ['xoxo-', SLACK, 12],
  ['xoxp-', SLACK, 12], ['xoxr-', SLACK, 12], ['xoxs-', SLACK, 12],
  ['glpat-', BASE64URL, 16],
  ['ghp_', ALNUM, 28], ['gho_', ALNUM, 28], ['ghs_', BASE64URL, 28, { tail: '(?:\\.[A-Za-z0-9_-]+){0,2}' }],
  ['ghu_', ALNUM, 28], ['ghr_', ALNUM, 28], ['github_pat_', '[A-Za-z0-9_]', 32],
  ['AKIA', '[A-Z0-9]', 12], ['ASIA', '[A-Z0-9]', 12], ['AIza', BASE64URL, 30],
  ['sk-', BASE64URL, 24, { reject: /^[a-z_-]+$/ }], ['hf_', ALNUM, 28], ['npm_', ALNUM, 28, { retainBody: true }],
  ...Object.values(MYCO_TOKENS).map(({ prefix }): [string, string, number] => [prefix, BASE64URL, TOKEN_FLOOR]),
];

const PROSE_FLOOR = 8;
const COMMAND_FLOOR = 6;
function prefixed(context: 'capture' | 'prose' | 'file' | 'command'): RegExp {
  const alternatives = PREFIXES.map(([prefix, body, floor, options]) => {
    if (context !== 'capture') {
      if (!options?.retainBody) body = BASE64URL;
      floor = context === 'command' && !options?.retainBody ? COMMAND_FLOOR : PROSE_FLOOR;
    }
    return '(' + prefix + ')' + body + '{' + floor + ',}' + (options?.tail ?? '');
  });
  return new RegExp('\\b(?:' + alternatives.join('|') + ')', context === 'file' ? 'i' : context === 'command' ? '' : 'g');
}
const CAPTURE_KEY = prefixed('capture');
const PROSE_KEY = prefixed('prose');
const COMMAND_KEY = prefixed('command');
const FILE_KEY = prefixed('file');

/** Openings are refused even for a label alone or a partial credential assignment. */
const FILE_HINT = /\baws_secret_access_key\b|\b(?:password|passwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|private[_-]?key)\b["']?\s*[:=]\s*["']?[^\s"'<>{}$]{8,}/i;

type Mark = (start: number, end: number, shape: string, keep?: number) => void;

/** A match covers the whole secret except group one, an optional introducer. */
const SHAPES = {
  bearer: /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
  basic: /(Basic\s+)[A-Za-z0-9._~+/=-]+/gi,
  authToken: /(auth[_-]?token=)[A-Za-z0-9._~+/=-]+/gi,
  installation: new RegExp(btoa('x-access-token:') + '[A-Za-z0-9+/_=-]+', 'g'),
};
const RULES = Object.entries(SHAPES);
const BEARER_FLOOR = 16;
function credential(shape: string, value: string): boolean {
  if (shape === 'installation') return true;
  if (shape !== 'basic') return value.length >= BEARER_FLOOR && /[a-z]/i.test(value) && /\d/.test(value);
  try { return atob(value).includes(':'); }
  catch (error) {
    if (error instanceof Error && error.name === 'InvalidCharacterError') return false;
    throw error;
  }
}

const ENV_WORD = /(?:^|_)(?:(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|PASSCODE|CREDENTIAL|AUTH|KEY)(?:_V?\d+)?|SECRET_KEY_BASE)$/;
const ENV_VALUE = /(?:"([^"\r\n]*)"|'([^'\r\n]*)')(?!\w)|((?!\()[^\s"']+)/uy;
const assignmentValue = (value: string) => /^.{8}/su.test(value) && !/[<>{}$\x60]/.test(value) && !/^\*+$/.test(value);
const assignmentName = (name: string) => /^[A-Z_][A-Z0-9_]*$/.test(name) && ENV_WORD.test(name);

function assignments(text: string, mark: Mark): void {
  const names = /\b([A-Z_][A-Z0-9_]*)=/g;
  for (let name; (name = names.exec(text)) !== null;) {
    if (!assignmentName(name[1]!)) continue;
    ENV_VALUE.lastIndex = names.lastIndex;
    const match = ENV_VALUE.exec(text);
    if (!match) continue;
    const value = match[1] ?? match[2] ?? match[3]!;
    const start = names.lastIndex + (match[3] === undefined ? 1 : 0);
    names.lastIndex = ENV_VALUE.lastIndex;
    if (!assignmentValue(value)) continue;
    mark(start, start + value.length, 'environment');
  }
}

function privateKeys(text: string, mark: Mark): void {
  const footer = /-----END ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----/gi;
  const header = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----/gi;
  for (let match; (match = header.exec(text)) !== null;) {
    footer.lastIndex = header.lastIndex;
    const label = match[1]!.toUpperCase();
    header.lastIndex = text.length;
    for (let end; (end = footer.exec(text)) !== null;) {
      if (end[1]!.toUpperCase() === label) { header.lastIndex = footer.lastIndex; break; }
    }
    mark(match.index, header.lastIndex, 'privateKey');
  }
}

/** Each candidate consumes its entire first segment, including on a missing dot. */
function webTokens(text: string, mark: Mark): void {
  const header = /\beyJ[A-Za-z0-9_-]{10,}/gi;
  const tail = /\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/iy;
  for (let match; (match = header.exec(text)) !== null;) {
    tail.lastIndex = header.lastIndex;
    if (tail.test(text)) mark(match.index, tail.lastIndex, 'jwt');
  }
}

function urlPasswords(text: string, mark: Mark): void {
  for (const match of text.matchAll(/(?<=[A-Za-z0-9+.-]):\/\/([^\s/?#@:'"]*:[^\s/?#"]+)/g)) {
    const authority = match[1]!;
    const at = authority.lastIndexOf('@');
    if (at <= authority.indexOf(':') + 1) continue;
    const start = match.index + match[0].length - authority.length;
    mark(start, start + at, 'url');
  }
}

function detect(text: string, mark: Mark, context: 'capture' | 'prose'): void {
  for (const match of text.matchAll(context === 'capture' ? CAPTURE_KEY : PROSE_KEY)) {
    const [prefix, , , options] = PREFIXES[match.findIndex((value, index) => index > 0 && value !== undefined) - 1]!;
    if (context === 'capture' && options?.reject?.test(match[0].slice(prefix.length))) continue;
    mark(match.index, match.index + match[0].length, prefix, prefix.length);
  }
  for (const [shape, pattern] of RULES) {
    for (const match of text.matchAll(pattern)) {
      const lead = match[1]?.length ?? 0;
      if (context === 'capture' && !credential(shape, match[0].slice(lead))) continue;
      mark(match.index + lead, match.index + match[0].length, shape);
    }
  }
  privateKeys(text, mark);
  webTokens(text, mark);
  urlPasswords(text, mark);
  assignments(text, mark);
  for (const { begin, raw, assigned } of strings(text)) {
    if (assigned) mark(begin, begin + raw.length, 'json');
  }
}

/** Map increasing decoded UTF-16 boundaries to the original spelling of a JSON string. */
function rawOffsets(raw: string) {
  let source = 0;
  let decoded = 0;
  return (offset: number) => {
    while (decoded < offset) {
      source += raw[source] !== '\\' ? 1 : raw[source + 1] === 'u' ? 6 : 2;
      decoded++;
    }
    return source;
  };
}

const utf8 = new TextEncoder();
type Span = { end: number; keep: number; exact: boolean };
type Mask = { exact: readonly string[]; replacement?: string; exactReplacement?: string; keepPrefix?: boolean };

type Spans = (Span | undefined)[];

/** Index by start so overlapping shapes are coalesced in one forward pass. */
function* ranges(spans: Spans) {
  for (let begin = 0; begin < spans.length; begin++) {
    const span = spans[begin];
    if (!span) continue;
    let { end, keep } = span;
    for (let i = begin + 1; i < end; i++) {
      const other = spans[i];
      if (other) {
        end = Math.max(end, other.end);
        keep = Math.min(keep, i - begin);
      }
    }
    yield { begin, end, keep, exact: span.exact };
    begin = end - 1;
  }
}

function maskValue(raw: string, text: string, mask: Mask, assigned = false): string {
  const context = mask.replacement === undefined ? 'capture' : 'prose';
  const spans: Spans = [];
  const mark: Mark = (begin, end, shape, keep = 0) => {
    const prior = spans[begin];
    spans[begin] = {
      end: Math.max(prior?.end ?? 0, end), keep: Math.min(prior?.keep ?? keep, keep),
      exact: prior?.exact === true || shape === 'exact',
    };
  };
  if (assigned) mark(0, text.length, 'json');
  for (const value of mask.exact) {
    if (!value) continue;
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) mark(at, at + value.length, 'exact');
  }
  // Exact values can end immediately before another key or overlap its prefix.
  if (!assigned && spans.length) {
    const parts: string[] = [];
    let from = 0;
    for (const { begin, end } of ranges(spans)) {
      parts.push(text.slice(from, begin), '*'.repeat(end - begin));
      from = end;
    }
    detect(parts.join('') + text.slice(from), mark, context);
  }
  if (!assigned) detect(text, mark, context);
  if (!spans.length) return raw;
  const offset = text === raw ? (at: number) => at : rawOffsets(raw);
  const out: string[] = [];
  let copied = 0;
  for (const { begin, end, keep, exact } of ranges(spans)) {
    const left = offset(begin + (mask.keepPrefix ? keep : 0));
    const right = offset(end);
    const replacement = exact ? mask.exactReplacement ?? mask.replacement : mask.replacement;
    out.push(raw.slice(copied, left), replacement ?? '*'.repeat(utf8.encode(raw.slice(left, right)).length));
    copied = right;
  }
  return out.join('') + raw.slice(copied);
}

function jsonLine(input: string): boolean {
  if (!/^\s*["[{]/.test(input)) return false;
  try { JSON.parse(input); return true; }
  catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/** Each quoted string and its raw coordinates, including pairs inside printed configuration text. */
function* strings(input: string) {
  const literal = /"(?:[^"\\]|\\.)*"/y;
  let end = 0;
  let named = false;
  while (end < input.length) {
    const quote = input.indexOf('"', end);
    if (quote < 0) break;
    literal.lastIndex = quote;
    const match = literal.exec(input);
    if (!match) break;
    const raw = match[0].slice(1, -1);
    let text = raw;
    if (raw.includes('\\')) {
      try { text = JSON.parse(match[0]); }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        named = false;
        end = literal.lastIndex;
        continue;
      }
    }
    const assigned = named && /^\s*:\s*$/.test(input.slice(end, quote)) && assignmentValue(text);
    yield { begin: quote + 1, raw, text, assigned };
    named = assignmentName(text);
    end = literal.lastIndex;
  }
}

/** Valid JSON is scanned string by string. Delimiters and unmasked escapes retain their original spelling. */
export function maskSecretShapes(input: string, mask: Mask): string {
  if (!jsonLine(input)) return maskValue(input, input, mask);
  const out: string[] = [];
  let copied = 0;
  for (const { begin, raw, text, assigned } of strings(input)) {
    const value = maskValue(raw, text, mask, assigned);
    out.push(input.slice(copied, begin), value);
    copied = begin + raw.length;
  }
  return out.join('') + input.slice(copied);
}

/** One ASCII byte per original UTF-8 byte, including the full spelling of every escape in a match. */
export function maskCapturedSecrets(input: string, exact: readonly string[] = []): string {
  return maskSecretShapes(input, { exact });
}

export function holdsSecret(text: string, context: 'file' | 'command'): boolean {
  if (context === 'command') return COMMAND_KEY.test(text);
  return FILE_HINT.test(text) || FILE_KEY.test(text) || maskCapturedSecrets(text) !== text;
}
