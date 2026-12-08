/**
 * What a failed private provider command may say about itself. Wrangler's output for such a command can echo the
 * statement or value it was given, so nothing passes on suspicion: a line is kept only when it matches a known
 * provider phrase in full, and any other line is reduced to its length and the provider tokens it carries (error
 * codes, HTTP status, and SQLite, D1 and network error names from fixed lists). Every kept fragment is rendered from this
 * module's own text or from parsed digits of bounded length, never copied from the output; a stored value can span
 * lines, so one of its lines can be shaped like any provider line.
 */

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const LEAD = /^(?:[✘X▲]\s*)?\[(?:ERROR|WARNING)\]\s*/u;
const MAX_DIAGNOSTIC_LINES = 12;

/** Whole lines Wrangler prints for D1 file imports and secret writes, kept as written here. */
const PROVIDER_LINES: readonly string[] = [
  'D1 reset before execute completed!',
  'File could not be uploaded. Please retry.',
  'File did not upload successfully. Please retry.',
  'File contents did not upload successfully. Please retry.',
  'Not currently importing anything.',
  'D1 DB exceeded its CPU time limit and was reset.',
  "D1 DB's isolate exceeded its memory limit and was reset.",
  'D1 DB is overloaded. Requests queued for too long.',
  'Exceeded maximum DB size.',
  'Network connection lost.',
  'fetch failed',
];

/** Words of the Cloudflare API paths Wrangler's D1 import and secret writes call; any other segment is an identifier. */
const API_PATH_WORDS: readonly string[] = [
  'accounts', 'd1', 'database', 'import', 'query', 'raw', 'export', 'workers', 'scripts', 'secrets', 'secrets-bulk', 'settings',
  'script-settings', 'versions', 'deployments', 'secrets_store', 'stores', 'storage', 'kv', 'namespaces', 'values', 'r2', 'buckets',
  'vectorize', 'indexes', 'memberships', 'user',
];
const API_PATH_IDENTIFIER = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * A Cloudflare API path rendered from fixed words, every other segment shown as `<id>`, or null when a segment is not
 * shaped like a path segment at all. A query string is dropped.
 */
export function providerEndpoint(raw: string): string | null {
  const segments = raw.split('?')[0]!.split('/');
  if (segments.length < 2 || segments.length > 16 || segments[0] !== '') return null;
  const rendered: string[] = [];
  for (const segment of segments.slice(1)) {
    const word = API_PATH_WORDS.find((known) => known === segment);
    if (word !== undefined) rendered.push(word);
    else if (API_PATH_IDENTIFIER.test(segment)) rendered.push('<id>');
    else return null;
  }
  return '/' + rendered.join('/');
}

/** Lines whose only variable parts are bounded numbers or an API path rendered by `providerEndpoint`. */
const PROVIDER_LINE_SHAPES: ReadonlyArray<{ shape: RegExp; render: (match: RegExpExecArray) => string | null }> = [
  { shape: /^A request to the Cloudflare API \(([^\s()]{1,400})\) failed\.$/, render: (m) => {
    const endpoint = providerEndpoint(m[1]!);
    return endpoint === null ? null : `A request to the Cloudflare API (${endpoint}) failed.`;
  } },
  { shape: /^(?:🌀\s*)?Processed (\d{1,12}) queries\.$/u, render: (m) => `Processed ${Number(m[1])} queries.` },
  { shape: /^(?:🚣\s*)?Executed (\d{1,12}) queries in (\d{1,9}(?:\.\d{1,6})?)ms \((\d{1,15}) rows read, (\d{1,15}) rows written\)$/u,
    render: (m) => `Executed ${Number(m[1])} queries in ${Number(m[2])}ms (${Number(m[3])} rows read, ${Number(m[4])} rows written)` },
  { shape: /^The API responded with a "Retry-After" header indicating you should wait (\d{1,6}) second\(s\) before retrying\.$/,
    render: (m) => `The API responded with a "Retry-After" header indicating you should wait ${Number(m[1])} second(s) before retrying.` },
];

/** Permission hints Wrangler prints with an authentication refusal, kept only when one of these appears whole. */
const PERMISSION_HINTS: readonly string[] = [
  'User->Memberships->Read', 'User->User Details->Read', 'Account->Account Settings->Read', 'Account->D1->Edit',
  'Account->Workers Scripts->Edit', 'Account->Secrets Store->Edit', 'Account->Workers R2 Storage->Edit', 'Account->Vectorize->Edit',
];

/** The known permission hints an output names, in this module's own text. */
export function providerPermissionHints(output: string): string[] {
  return PERMISSION_HINTS.filter((hint) => output.includes(hint));
}

/** Provider phrases recognised inside a line that is otherwise withheld. */
const PROVIDER_PHRASES: readonly string[] = [
  'Statement too long', 'too many SQL variables', 'string or blob too big', 'UNIQUE constraint failed',
  'FOREIGN KEY constraint failed', 'NOT NULL constraint failed', 'CHECK constraint failed', 'syntax error',
  'no such table', 'already exists', 'database is locked', 'CPU time limit', 'memory limit', 'overloaded',
  'Exceeded maximum DB size', 'Network connection lost', 'fetch failed', 'socket hang up', 'timed out',
  'Please retry', 'Got response',
];

const NETWORK_ERRORS = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'] as const;
/** SQLite result names and D1 error prefixes a provider answer can carry. */
const RESULT_NAMES = [
  'SQLITE_ERROR', 'SQLITE_INTERNAL', 'SQLITE_PERM', 'SQLITE_ABORT', 'SQLITE_BUSY', 'SQLITE_LOCKED', 'SQLITE_NOMEM', 'SQLITE_READONLY',
  'SQLITE_INTERRUPT', 'SQLITE_IOERR', 'SQLITE_CORRUPT', 'SQLITE_FULL', 'SQLITE_CANTOPEN', 'SQLITE_PROTOCOL', 'SQLITE_SCHEMA',
  'SQLITE_TOOBIG', 'SQLITE_CONSTRAINT', 'SQLITE_MISMATCH', 'SQLITE_MISUSE', 'SQLITE_RANGE', 'SQLITE_NOTADB', 'SQLITE_AUTH',
  'SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_CONSTRAINT_PRIMARYKEY', 'SQLITE_CONSTRAINT_FOREIGNKEY', 'SQLITE_CONSTRAINT_NOTNULL',
  'SQLITE_CONSTRAINT_CHECK', 'SQLITE_CONSTRAINT_TRIGGER',
  'D1_ERROR', 'D1_TYPE_ERROR', 'D1_COLUMN_NOTFOUND', 'D1_DUMP_ERROR', 'D1_EXEC_ERROR', 'D1_RESET_DO',
] as const;

/** Tokens recognised inside a withheld line, each rendered from its parsed parts. */
function tokensOf(line: string): string[] {
  const found: string[] = [];
  for (const m of line.matchAll(/\[code:\s*(\d{1,5})\]/g)) found.push(`code ${Number(m[1])}`);
  for (const m of line.matchAll(/\b(?:HTTP(?:\/[\d.]{1,3})?|status(?: code)?)\s*:?\s*([1-5]\d\d)(?!\d)/gi)) found.push(`HTTP ${Number(m[1])}`);
  for (const name of [...RESULT_NAMES, ...NETWORK_ERRORS]) if (new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(line)) found.push(name);
  const lower = line.toLowerCase();
  for (const phrase of PROVIDER_PHRASES) if (lower.includes(phrase.toLowerCase())) found.push(`"${phrase}"`);
  return [...new Set(found)];
}

function lineDiagnostic(raw: string): string | null {
  const line = raw.replace(ANSI, '').trim().replace(LEAD, '').trim();
  if (line === '') return null;
  const known = PROVIDER_LINES.find((phrase) => phrase === line);
  if (known !== undefined) return known;
  for (const { shape, render } of PROVIDER_LINE_SHAPES) {
    const match = shape.exec(line);
    const rendered = match === null ? null : render(match);
    if (rendered !== null) return rendered;
  }
  const tokens = tokensOf(line);
  return `[${line.length} characters withheld${tokens.length === 0 ? '' : `; recognised: ${tokens.join(', ')}`}]`;
}

/**
 * The provider's answer to a failed private command, with every statement and value withheld. Consecutive withheld
 * lines that carry no recognised token collapse into one count; the result is capped at a fixed number of lines.
 */
export function providerDiagnostic(stdout: string, stderr: string): string {
  const out: string[] = [];
  let quiet = 0;
  let quietCharacters = 0;
  const flushQuiet = () => {
    if (quiet > 0) out.push(`[${quiet} line${quiet === 1 ? '' : 's'}, ${quietCharacters} characters withheld]`);
    quiet = 0;
    quietCharacters = 0;
  };
  for (const raw of (stderr + '\n' + stdout).split(/\r?\n/)) {
    const said = lineDiagnostic(raw);
    if (said === null) continue;
    const bare = /^\[(\d+) characters withheld\]$/.exec(said);
    if (bare !== null) { quiet++; quietCharacters += Number(bare[1]); continue; }
    flushQuiet();
    out.push(said);
  }
  flushQuiet();
  if (out.length === 0) return 'the provider printed nothing';
  const shown = out.slice(0, MAX_DIAGNOSTIC_LINES);
  if (out.length > shown.length) shown.push(`[${out.length - shown.length} more diagnostic lines withheld]`);
  return shown.join(' | ');
}
