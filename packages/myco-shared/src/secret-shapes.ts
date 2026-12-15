/** A minted token carries an unpadded base64url random part. */
const TOKEN_BYTES = 32;
const TOKEN_CHARS = Math.ceil(TOKEN_BYTES * 4 / 3);
const TOKEN_BODY = '[A-Za-z0-9_-]{' + TOKEN_CHARS + '}';
export const RANDOM_TOKEN_PATTERN = new RegExp('^' + TOKEN_BODY + '$');

function token(prefix: string, digest: 'random' | 'whole' = 'random') {
  const pattern = new RegExp('^' + prefix + TOKEN_BODY + '$');
  return {
    prefix, pattern, bytes: TOKEN_BYTES, digest,
    format: (random: string) => prefix + random,
    digestInput(value: string) {
      if (!pattern.test(value)) throw new TypeError('Invalid credential shape');
      return digest === 'whole' ? value : value.slice(prefix.length);
    },
  };
}

const SESSION_PREFIX = 'mycosession_';
export const MYCO_TOKENS = {
  member: token('mycomember_'),
  run: token('mycotask_'),
  invitation: token('mycoinvite_'),
  sandbox: token('mycosandbox_'),
  device: token('mycodevice_'),
  registration: token('mycoregister_'),
  link: token('mycolink_'),
  grant: token('mycoext_', 'whole'),
  runner: token('mycorun_', 'whole'),
  telemetry: token('mycootel_', 'whole'),
  session: {
    prefix: SESSION_PREFIX, digest: 'signed',
    pattern: new RegExp('^' + SESSION_PREFIX + '[A-Za-z0-9_-]+\\.' + TOKEN_BODY + '$'),
    format: (payload: string) => SESSION_PREFIX + payload,
  },
} as const;

export const invitationToken = (projectId?: string | null) => projectId == null ? MYCO_TOKENS.invitation : MYCO_TOKENS.sandbox;
export const ENROLLMENT_KEY_PATTERN = new RegExp([MYCO_TOKENS.invitation, MYCO_TOKENS.sandbox].map(kind => kind.pattern.source).join('|'));

export const SUBSCRIPTION_TOKEN_PREFIX = 'sk-ant-oat';
const ALNUM = '[A-Za-z0-9]';
const BASE64URL = '[A-Za-z0-9_-]';
const SLACK = '[A-Za-z0-9-]';
const BASE64 = '[A-Za-z0-9+/]';
const TOKEN_FLOOR = 40;
const DOTTED = '(?:\\.[A-Za-z0-9_-]+){0,2}';
const HEX = '[a-f0-9]';
const AWS_BODY = '[A-Z0-9]';
const AWS_LENGTH = 16;
const AWS_FILE = AWS_BODY + '{' + AWS_LENGTH + '}\\b';
const GH_FILE = ALNUM + '{36,}';
const SLACK_FILE = SLACK + '{10,}';
type KeyOptions = { retainBody?: boolean; fixed?: boolean; tail?: string; reject?: RegExp; file?: string };
const PREFIXES: readonly [prefix: string, body: string, floor: number, options?: KeyOptions][] = [
  ['sk_live_', ALNUM, 20], ['rk_live_', ALNUM, 20], ['sk_test_', ALNUM, 20], ['rk_test_', ALNUM, 20],
  ['whsec_', BASE64, 20, { retainBody: true, tail: '=*' }],
  ...['xoxa-', 'xoxb-', 'xoxp-', 'xoxr-', 'xoxs-'].map((prefix): [string, string, number, KeyOptions] =>
    [prefix, SLACK, 12, { file: SLACK_FILE }]),
  ['xoxo-', SLACK, 12], ['xapp-', SLACK, 12], ['xoxe-', SLACK, 12],
  ['xoxe.xoxb-', SLACK, 12], ['xoxe.xoxp-', SLACK, 12], ['xoxe.xapp-', SLACK, 12],
  ['glpat-', BASE64URL, 16, { tail: DOTTED }],
  ...['ghp_', 'gho_', 'ghu_', 'ghr_'].map((prefix): [string, string, number, KeyOptions] =>
    [prefix, ALNUM, 28, { file: GH_FILE }]),
  ['ghs_', BASE64URL, 28, { tail: DOTTED, file: GH_FILE }],
  ['github_pat_', '[A-Za-z0-9_]', 32, { file: '[A-Za-z0-9_]{22,}' }],
  ['AKIA', AWS_BODY, AWS_LENGTH, { fixed: true, file: AWS_FILE }], ['ASIA', AWS_BODY, AWS_LENGTH, { fixed: true }],
  ['AIza', BASE64URL, 30, { file: BASE64URL + '{35}\\b' }],
  ['ya29.', BASE64URL, 24, { tail: '(?:\\.[A-Za-z0-9_-]+)*' }], ['GOCSPX-', BASE64URL, 20],
  ['sk-', BASE64URL, 24, { reject: /^[a-z_-]+$/, file: BASE64URL + '{20,}' }],
  ['hf_', ALNUM, 28, { retainBody: true }], ['npm_', ALNUM, 28, { retainBody: true }],
  ['xai-', ALNUM, 48], ['gsk_', ALNUM, 40], ['pypi-', BASE64URL, 80],
  ['dop_v1_', HEX, 48], ['sbp_', HEX, 32],
  ['SG.', BASE64URL, 20, { tail: '\\.[A-Za-z0-9_-]{40,}' }],
  ['AGE-SECRET-KEY-1', '[023456789ACDEFGHJKLMNPQRSTUVWXYZ]', 52, { retainBody: true }],
  ...Object.values(MYCO_TOKENS).map(({ prefix, digest }): [string, string, number, KeyOptions] =>
    [prefix, BASE64URL, TOKEN_FLOOR, digest === 'signed' ? { tail: '\\.' + BASE64URL + '+' } : {}]),
];

const PROSE_FLOOR = 8;
const COMMAND_FLOOR = 6;
const PRIVATE_HEADER = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----/gi;
const PRIVATE_FOOTER = /-----END ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----/gi;
const JWT_HEADER = /\beyJ[A-Za-z0-9_-]{10,}/g;
const JWT_TAIL = /\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/y;

function prefixed(context: 'capture' | 'prose' | 'command'): RegExp {
  const alternatives = PREFIXES.map(([prefix, body, floor, options]) => {
    if (context !== 'capture') {
      if (!options?.retainBody) body = BASE64URL;
      floor = context === 'command' && !options?.retainBody ? COMMAND_FLOOR : PROSE_FLOOR;
    }
    const count = options?.fixed && context === 'capture' ? floor : floor + ',';
    return '(' + prefix.replaceAll('.', '\\.') + ')' + body + '{' + count + '}' + (options?.tail ?? '');
  });
  return new RegExp('(?:\\b|(?<=%[0-9A-Fa-f]{2}))(?:' + alternatives.join('|') + ')', context === 'command' ? '' : 'g');
}
const CAPTURE_KEY = prefixed('capture');
const PROSE_KEY = prefixed('prose');
const COMMAND_KEY = prefixed('command');

/** Prompt openings also refuse case-insensitive hints, including labels and incomplete values. */
const FILE_HINT = new RegExp([
  PRIVATE_HEADER.source, /\baws_secret_access_key\b/.source,
  ...PREFIXES.flatMap(([prefix, , , options]) => options?.file ? ['\\b' + prefix + options.file] : []),
  JWT_HEADER.source + '\\.eyJ[A-Za-z0-9_-]{10,}\\.',
  /\b(?:password|passwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|private[_-]?key)\b["']?\s*[:=]\s*["']?[^\s"'<>{}$]{8,}/.source,
].join('|'), 'i');

type Mark = (begin: number, end: number, shape: string, keep?: number) => void;

/** Group one, when present, is the introducer to retain. */
const SHAPES = {
  bearer: /(Bearer(?:[ \t]+|%20))[A-Za-z0-9._~+/:=-]+/gi,
  basic: /(Basic[ \t]+)[A-Za-z0-9+/=]+/gi,
  authToken: /(auth[_-]?token=)[A-Za-z0-9._~+/=-]+/gi,
  installation: new RegExp(btoa('x-access-token:') + '[A-Za-z0-9+/_=-]+', 'g'),
};
const RULES = Object.entries(SHAPES);
const PROSE_RULES = Object.entries({
  ...SHAPES,
  bearer: /(Bearer(?:\s+|%20))[A-Za-z0-9._~+/:=-]+/gi,
  basic: /(Basic\s+)[A-Za-z0-9._~+/=-]+/gi,
  http: /(\bhttps?:\/\/)[^\s/@:'"]+:[^\s/@'"]+(?=@)/gi,
});
const CREDENTIAL_FLOOR = 16;
const LETTER = /[a-z]/i;
const DIGIT = /\d/;
const PRINTABLE = /^[\x20-\x7e]+$/;
const BASIC_GROUP = 4;
const VALUE_FLOOR = 8;
const credentialLike = (value: string) => value.length >= CREDENTIAL_FLOOR && LETTER.test(value) && DIGIT.test(value);

function credential(shape: string, value: string): boolean {
  if (shape === 'installation') return true;
  if (shape !== 'basic') return credentialLike(value);
  if (value.length < VALUE_FLOOR || value.length % BASIC_GROUP !== 0) return false;
  try {
    const decoded = atob(value);
    const colon = decoded.indexOf(':');
    return colon >= 0 && colon < decoded.length - 1 && PRINTABLE.test(decoded);
  } catch (error) {
    if (error instanceof Error && error.name === 'InvalidCharacterError') return false;
    throw error;
  }
}

const PASSWORDS = new Set(['PASSWORD', 'PASSWD', 'PASSPHRASE', 'PASSCODE', 'PASS', 'PWD']);
const UNAMBIGUOUS = new Set(['TOKEN', 'SECRET', 'CREDENTIAL', 'CREDENTIALS', ...PASSWORDS]);
const AMBIGUOUS = new Set(['KEY', 'AUTH']);
const QUALIFIERS = new Set([
  'API', 'SECRET', 'PRIVATE', 'ACCESS', 'SIGNING', 'ENCRYPTION', 'MASTER', 'LICENSE',
  'CLIENT', 'SERVICE', 'DEPLOY', 'WEBHOOK', 'AUTH',
]);
const JOINED = new Set(['APIKEY', 'ACCESSKEY', 'PRIVATEKEY', 'SECRETKEY']);
const SUFFIX = /^(?:V?\d+|B64|BASE64|PEM)$/;
const UPPER_NAME = /^[A-Z_][A-Z0-9_]*$/;
const SETTING_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const PART_BREAK = /[_-]|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/;
const SPACE = /\s/;
const PLACEHOLDER = /[<>{}$\x60]|^\*+$/;
const MIN_VALUE = new RegExp('^.{' + VALUE_FLOOR + '}', 'su');

/**
 * What a setting's name says about its value. `word`: any value of the floor or longer with no white space.
 * `mixed`: the value must also be shaped like a credential. `opaque`: shaped like a credential and made only of
 * letters, digits, `-` and `_`, so a path, address or dotted name is never taken for a key.
 *
 * KEY and AUTH name a secret outright only when a qualifier is one of the name's earlier parts (`API_KEY`,
 * `SECRET_WRAP_KEY`). Unqualified, an upper-case environment name
 * (`STRIPE_KEY`) holds an opaque credential often enough to mask one; a name in any other casing (`cacheKey`,
 * `embedKey`, a bare `key`) is a field of ordinary data, whose values are ids and hashes, and is not a secret's name.
 */
type ValueRule = 'password' | 'word' | 'mixed' | 'opaque';
function settingRule(name: string): ValueRule | undefined {
  if (!SETTING_NAME.test(name)) return;
  const upper = UPPER_NAME.test(name);
  const parts = upper ? name.split('_') : name.split(PART_BREAK).map(part => part.toUpperCase());
  if (parts.includes('PUBLIC')) return;
  if (SUFFIX.test(parts.at(-1)!) || parts.slice(-3).join('_') === 'SECRET_KEY_BASE') parts.pop();
  const word = parts.pop()!;
  if (PASSWORDS.has(word)) return upper ? 'password' : 'word';
  const ambiguous = AMBIGUOUS.has(word);
  if (!ambiguous && !UNAMBIGUOUS.has(word) && !JOINED.has(word)) return;
  const qualified = !ambiguous || parts.some(part => QUALIFIERS.has(part));
  if (!upper) return qualified ? 'mixed' : undefined;
  return qualified ? 'word' : 'opaque';
}

const OPAQUE = /^[A-Za-z0-9_-]+$/;
/** A value that is itself a constant's name (`ENV_MEMBER_TOKEN="MYCO_MEMBER_TOKEN"` in bundled code) names a setting. */
const CONSTANT_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
function secretSetting(rule: ValueRule | undefined, value: string): boolean {
  if (!rule || !MIN_VALUE.test(value) || PLACEHOLDER.test(value)) return false;
  if (rule === 'password') return true;
  if (SPACE.test(value) || CONSTANT_NAME.test(value)) return false;
  if (rule === 'word') return true;
  return credentialLike(value) && (rule === 'mixed' || OPAQUE.test(value));
}

const ENV_NAME = /\b([A-Z_][A-Z0-9_]*)=/g;
const ENV_VALUE = /(?:"([^"\r\n]*)"|'([^'\r\n]*)')(?!\w)|((?!\()(?:(?!<\/)[^\s"';,)\]}])+)/uy;
const LITERAL = /"[^"\\\r\n]*(?:\\[^\r\n][^"\\\r\n]*)*"/y;
/** A key stands where JSON puts one: after `{` or `,`, or first on its line (indented, or after a diff or quote marker). */
const PRINTED_SETTING = new RegExp('(?:[{,]\\s*|^[ \\t]*(?:[+>-][ \\t]*)?)(' + LITERAL.source + ')\\s*:\\s*(' + LITERAL.source + ')', 'gm');

function decode(literal: string): string {
  return literal.includes('\\') ? JSON.parse(literal) : literal.slice(1, -1);
}

function assignments(text: string, mark: Mark): void {
  for (let name; (name = ENV_NAME.exec(text)) !== null;) {
    const rule = settingRule(name[1]!);
    if (!rule) continue;
    ENV_VALUE.lastIndex = ENV_NAME.lastIndex;
    const match = ENV_VALUE.exec(text);
    if (!match) continue;
    const value = match[1] ?? match[2] ?? match[3]!;
    const begin = ENV_NAME.lastIndex + (match[3] === undefined ? 1 : 0);
    ENV_NAME.lastIndex = ENV_VALUE.lastIndex;
    if (secretSetting(rule, value)) mark(begin, begin + value.length, 'environment');
  }
  for (let pair; (pair = PRINTED_SETTING.exec(text)) !== null;) {
    try {
      if (secretSetting(settingRule(decode(pair[1]!)), decode(pair[2]!))) {
        mark(PRINTED_SETTING.lastIndex - pair[2]!.length + 1, PRINTED_SETTING.lastIndex - 1, 'json');
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
}

function privateKeys(text: string, mark: Mark): void {
  for (let match; (match = PRIVATE_HEADER.exec(text)) !== null;) {
    PRIVATE_FOOTER.lastIndex = PRIVATE_HEADER.lastIndex;
    const label = match[1]!.toUpperCase();
    PRIVATE_HEADER.lastIndex = text.length;
    for (let end; (end = PRIVATE_FOOTER.exec(text)) !== null;) {
      if (end[1]!.toUpperCase() === label) { PRIVATE_HEADER.lastIndex = PRIVATE_FOOTER.lastIndex; break; }
    }
    mark(match.index, PRIVATE_HEADER.lastIndex, 'privateKey');
  }
}

/** Each candidate consumes its entire first segment, including on a missing dot. */
function webTokens(text: string, mark: Mark): void {
  for (let match; (match = JWT_HEADER.exec(text)) !== null;) {
    JWT_TAIL.lastIndex = JWT_HEADER.lastIndex;
    if (JWT_TAIL.test(text)) mark(match.index, JWT_TAIL.lastIndex, 'jwt');
  }
}

const AUTHORITY = /(?<=[A-Za-z0-9+.-]):\/\/([^\s/?#@:'",;<>()\[\]{}]*:[^\s/?#'",;<>()\[\]{}]+)/g;
function urlPasswords(text: string, mark: Mark): void {
  for (let match; (match = AUTHORITY.exec(text)) !== null;) {
    const authority = match[1]!;
    const at = authority.lastIndexOf('@');
    if (at <= authority.indexOf(':') + 1) continue;
    const begin = AUTHORITY.lastIndex - authority.length;
    mark(begin, begin + at, 'url');
  }
}

function detect(text: string, mark: Mark, prose: boolean): void {
  const keys = prose ? PROSE_KEY : CAPTURE_KEY;
  for (let match; (match = keys.exec(text)) !== null;) {
    const [prefix, , , options] = PREFIXES[match.findIndex((value, index) => index > 0 && value !== undefined) - 1]!;
    if (!prose && options?.reject?.test(match[0].slice(prefix.length))) continue;
    mark(match.index, keys.lastIndex, prefix, prefix.length);
  }
  for (const [shape, pattern] of prose ? PROSE_RULES : RULES) {
    for (let match; (match = pattern.exec(text)) !== null;) {
      const lead = match[1]?.length ?? 0;
      if (!prose && !credential(shape, match[0].slice(lead))) continue;
      mark(match.index + lead, pattern.lastIndex, shape);
    }
  }
  privateKeys(text, mark);
  webTokens(text, mark);
  urlPasswords(text, mark);
  assignments(text, mark);
}

/** Map increasing decoded UTF-16 boundaries to the original spelling of a JSON string. */
function rawOffsets(raw: string, fragment = false) {
  let source = 0;
  let decoded = 0;
  return (offset: number) => {
    while (decoded < offset) {
      const next = raw[source + 1];
      if (raw[source] !== '\\' || (fragment && next !== '"' && next !== '\\')) source++;
      else source += next === 'u' ? 6 : 2;
      decoded++;
    }
    return source;
  };
}


type Span = { begin: number; end: number; keep: number; exact: boolean };
type Mask = { transcript?: boolean; exact: readonly string[]; replacement?: string; exactReplacement?: string; keepPrefix?: boolean; strict?: boolean };
type Offset = (at: number) => number;
type Emit = (begin: number, end: number, exact: boolean, literal?: string) => void;
// Printable ASCII except double quote and backslash. A raw JSON escape consumes its whole spelling.
const MASKABLE = /[\x20-\x21\x23-\x5b\x5d-\x7e]+/g;
const ESCAPE = /\\(?:u[\da-fA-F]{4}|.)/g;
const JSON_OPEN = /^\s*["[{]/;
const STRING_VALUE = /\s*:\s*"/y;
const MAX_JSON_DEPTH = 3;
const MAX_PASSES = 3;
const MIN_NAME = 3; // KEY, PWD
const MIN_SHAPE = 7; // a://:b@

function jsonLine(input: string): boolean {
  if (!JSON_OPEN.test(input)) return false;
  try { JSON.parse(input); return true; }
  catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/* Each pattern and exact value emits one ordered run. Merge only when a new run goes back. */
function merge(earlier: Span[], later: Span[]): Span[] {
  if (!earlier.length) return later;
  const result: Span[] = [];
  let i = 0;
  let j = 0;
  while (i < earlier.length || j < later.length) {
    const first = j === later.length || (i < earlier.length && earlier[i]!.begin <= later[j]!.begin);
    result.push(first ? earlier[i++]! : later[j++]!);
  }
  return result;
}

/** Merge overlaps before translating increasing boundaries through any enclosing strings. */
function flat(text: string, mask: Mask, assigned: boolean, emit: Emit): void {
  let ordered: Span[] = [];
  let run: Span[] = [];
  const mark: Mark = (begin, end, shape, keep = 0) => {
    if (run.length && run[run.length - 1]!.begin > begin) {
      ordered = merge(ordered, run);
      run = [];
    }
    run.push({ begin, end, keep, exact: shape === 'exact' });
  };
  if (assigned) mark(0, text.length, 'json');
  for (const value of mask.exact) {
    if (!value) continue;
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) mark(at, at + value.length, 'exact');
  }
  if (!assigned) detect(text, mark, mask.replacement !== undefined && !mask.strict);
  const spans = merge(ordered, run);
  for (let i = 0; i < spans.length; i++) {
    const { begin, exact } = spans[i]!;
    let { end, keep } = spans[i]!;
    while (i + 1 < spans.length && spans[i + 1]!.begin < end) {
      const next = spans[++i]!;
      end = Math.max(end, next.end);
      keep = Math.min(keep, next.begin - begin);
    }
    const left = begin + (mask.keepPrefix ? keep : 0);
    if (mask.replacement !== undefined) {
      emit(left, end, exact);
      continue;
    }
    const value = text.slice(left, end);
    for (const part of value.matchAll(MASKABLE)) {
      emit(left + part.index, left + part.index + part[0].length, exact);
    }
  }
}

/** Recurse on decoded JSON strings through three layers, then use flat detection at the depth bound. */
function scan(text: string, mask: Mask, min: number, depth: number, assigned: boolean, emit: Emit): void {
  if (text.length < min) return;
  if (depth >= MAX_JSON_DEPTH || !jsonLine(text)) {
    if (depth !== 0 || !mask.transcript || !text.includes('\\')) return flat(text, mask, assigned, emit);
    // A cut line still has escaped word breaks and quoted settings. Only quotes and backslashes shrink in the search copy.
    const search = text.replace(/\\[\\nrt"]/g, pair => pair[1] === '"' || pair[1] === '\\' ? pair[1] : '\n\n');
    const offset = search.length === text.length ? identity : rawOffsets(text, true);
    return flat(search, mask, assigned, (begin, end, exact) => emit(offset(begin), offset(end), exact));
  }
  let cursor = 0;
  let rule: ValueRule | undefined;
  while (cursor < text.length) {
    const quote = text.indexOf('"', cursor);
    if (quote < 0) break;
    LITERAL.lastIndex = quote;
    if (!LITERAL.test(text)) throw new SyntaxError('Could not read the quoted text.');
    cursor = LITERAL.lastIndex;
    const begin = quote + 1;
    STRING_VALUE.lastIndex = cursor;
    const isKey = cursor - begin - 1 >= MIN_NAME && STRING_VALUE.test(text);
    if (cursor - begin - 1 < min && !isKey) {
      rule = undefined;
      continue;
    }
    const value = decode(text.slice(quote, cursor));
    const secret = assigned || secretSetting(rule, value);
    rule = isKey ? settingRule(value) : undefined;
    if (value.length < min) continue;
    const offset: Offset = value.length === cursor - begin - 1 ? identity : rawOffsets(text.slice(begin, cursor - 1));
    scan(value, mask, min, depth + 1, secret, (left, right, exact, literal) => {
      const start = begin + offset(left);
      const end = begin + offset(right);
      if (literal !== undefined) return emit(start, end, exact, literal);
      let from = start;
      if (mask.replacement === undefined && end - start !== right - left) {
        for (const escape of text.slice(start, end).matchAll(ESCAPE)) {
          const at = start + escape.index;
          if (at > from) emit(from, at, exact);
          from = at + escape[0].length;
          // Only decoded MASKABLE characters reach this span. An escaped slash (\/) has no two-byte spelling of '*'.
          if (escape[0].startsWith('\\u')) emit(at + 2, from, exact, '002a');
        }
      }
      if (end > from) emit(from, end, exact);
    });
  }
}

const identity: Offset = at => at;

function replaceSpans(input: string, mask: Mask, min: number): string {
  const out: string[] = [];
  let copied = 0;
  scan(input, mask, min, 0, false, (left, right, exact, literal) => {
    const replacement = literal ?? (exact ? mask.exactReplacement ?? mask.replacement : mask.replacement);
    out.push(input.slice(copied, left), replacement ?? '*'.repeat(right - left));
    copied = right;
  });
  return copied ? out.join('') + input.slice(copied) : input;
}

/** A masked neighbour can expose another word boundary. Only capture repeats, at most three passes. */
export function maskSecretShapes(input: string, mask: Mask): string {
  const min = mask.exact.reduce((n, value) => value ? Math.min(n, value.length) : n, MIN_SHAPE);
  const limit = mask.replacement === undefined ? MAX_PASSES : 1;
  for (let pass = 0; pass < limit; pass++) {
    const masked = replaceSpans(input, mask, min);
    if (masked === input) break;
    input = masked;
  }
  return input;
}

/** Keep UTF-8 positions and non-ASCII characters, masking escaped printable ASCII at its original width. */
export function maskCapturedSecrets(input: string, exact: readonly string[] = [], transcript = false): string {
  return maskSecretShapes(input, { exact, transcript });
}

export function holdsSecret(text: string, context: 'file' | 'command'): boolean {
  if (context === 'command') return COMMAND_KEY.test(text);
  return FILE_HINT.test(text) || maskCapturedSecrets(text) !== text;
}
