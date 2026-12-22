/** One answer, or every page of a list followed to its end. */
export interface Answer { status: number; headers: Record<string, string>; pages: unknown[]; text: string }

/** Headers the transport writes about itself, and those the parity harness adds: which worker answered, and how many rows it read, which the walk does not compare. */
const TRANSPORT = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'cf-ray', 'server', 'mf-loop-probe', 'x-myco-parity-worker', 'x-parity-rows-read']);
export const headersOf = (headers: Headers): Record<string, string> => Object.fromEntries([...headers].filter(([name]) => !TRANSPORT.has(name)).sort());

/** Every leaf of an answer, by its path. */
function leaves(value: unknown, path = '', into = new Map<string, unknown>()): Map<string, unknown> {
  if (Array.isArray(value)) { into.set(`${path}.length`, value.length); value.forEach((inner, index) => leaves(inner, `${path}[${index}]`, into)); }
  else if (value !== null && typeof value === 'object') for (const [key, inner] of Object.entries(value)) leaves(inner, `${path}.${key}`, into);
  else into.set(path, value);
  return into;
}
const shape = ({ status, headers, pages }: Answer) => leaves({ status, headers, pages });

/** The paths at which two answers differ, with both values. */
export function differences(before: Answer, after: Answer): Map<string, [unknown, unknown]> {
  const left = shape(before), right = shape(after), found = new Map<string, [unknown, unknown]>();
  for (const path of new Set([...left.keys(), ...right.keys()])) if (!Object.is(left.get(path), right.get(path))) found.set(path, [left.get(path), right.get(path)]);
  return found;
}

/** The instants a walk may read: from when it began to the furthest deadline a request it makes can set. */
export interface Window { from: number; until: number }
/** Positions a client hands back unread, and the ids a recall gives what it just served. */
const OPAQUE = /(cursor|receiptId|answerId)$/i;
/** Where a sign-in is sent, and the state it plants: each answer mints its own. */
const MINTED = /^\.headers\.(location|set-cookie)$/;
const unminted = (value: unknown): string => String(value).replace(/[A-Za-z0-9_.-]{20,}/g, '<minted>');
const ELAPSED = /\.(took_ms|tookMs|elapsedMs|ageMs|server-timing|stage_ms\.\w+)$/;
/** How full the machine's own disk is, which an administrator reads and every write moves. */
const MEASURED = /\.(size|limit)\.value$/;

/** Whether a field that moved while nothing changed is one that may: an instant of this walk, an opaque position, or how long the request took. */
export function mayMove(path: string, [before, after]: [unknown, unknown], { from, until }: Window): boolean {
  if (ELAPSED.test(path) || MEASURED.test(path)) return true;
  if (OPAQUE.test(path)) return typeof before === 'string' && typeof after === 'string';
  if (MINTED.test(path) && unminted(before) === unminted(after)) return true;
  const instant = (value: unknown): boolean => {
    const written = typeof value === 'string' ? /(\d{4}-\d\d-\d\dT\d\d)[:-](\d\d)[:-](\d\d)[.-](\d{3})Z/.exec(value) : null;
    const at = typeof value === 'number' ? value : written === null ? NaN : Date.parse(`${written[1]}:${written[2]}:${written[3]}.${written[4]}Z`);
    return at >= from && at <= until;
  };
  return instant(before) && instant(after);
}

/** A runner that takes up another Project's work is busy, and nothing says with what: `runnerBusy` holds the whole answer to that. */
export function onlyBusy(path: string, [before, after]: [unknown, unknown]): boolean {
  const turned = { busy: [null, true], display: ['Online', 'Busy'], lastReason: ['no_work', 'claimed'] }[/\.runners\[\d+\]\.(\w+)$/.exec(path)?.[1] ?? ''];
  if (turned !== undefined) return before === turned[0] && after === turned[1];
  if (path.endsWith('.totals.busy')) return Number(after) > Number(before);
  // Whoever starts a task is offered the runners that are free.
  if (/\.workers(\.length)?$/.test(path)) return Number(after) < Number(before);
  if (/\.workers\[\d+\]\./.test(path)) return after === undefined;
  const idle = (marks: unknown): string => String(marks).split('|').map(runner => runner.replace(/:(Busy|Online)::([^:]*)$/, ':$2')).sort().join('|');
  return path.endsWith('.marks.fleet') && idle(before) === idle(after);
}
/** A person's own joining and leaving counts up their own machines' settings, whose values stay as they were. */
export const recounted = (path: string, [before, after]: [unknown, unknown]): boolean =>
  /\.leaves\[\d+\]\.revision$/.test(path) && String(before).replace(/^m\d+-/, '') === String(after).replace(/^m\d+-/, '');

const decoded = (token: string): string => {
  try { return new TextDecoder('utf-8', { fatal: false }).decode(Uint8Array.from(atob(token.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0))); } catch { return ''; }
};

/** Which of `secrets` a text carries, as it stands, as a URL escapes it, or inside anything in it that decodes as base64url. */
export function carried(text: string, secrets: readonly string[]): string[] {
  let unescaped = text;
  try { unescaped = decodeURIComponent(text); } catch { /* not an escaped text */ }
  const inner = (text.match(/[A-Za-z0-9_-]{8,}/g) ?? []).flatMap(token => {
    const once = decoded(token);
    return [once, ...(once.match(/[A-Za-z0-9_-]{8,}/g) ?? []).map(decoded)];
  });
  const readable = [text, unescaped, ...inner];
  return secrets.filter(secret => readable.some(value => value.includes(secret)));
}

/** An answer with every id of its Project written alike, so two requests for different records compare. Whether it may carry one at all is `carried`'s to say. */
export function unnamed(answer: Answer, ids: Iterable<string>): Answer {
  const names = [...ids].sort((left, right) => right.length - left.length);
  const rename = (value: unknown): unknown => typeof value === 'string' ? names.reduce((text, id) => text.replaceAll(id, '<id>'), value)
    : Array.isArray(value) ? value.map(rename) : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [String(rename(key)), rename(inner)])) : value;
  return { status: answer.status, headers: rename(answer.headers) as Record<string, string>, pages: rename(answer.pages) as unknown[], text: String(rename(answer.text)) };
}

const PERSISTS = ['persisted', 'stored'] as const;
/** Whether an answer is the success its route or tool promises, and not a refusal carried on a 200. */
export function succeeded({ status, pages }: Answer): boolean {
  if (status < 200 || status >= 400) return false;
  const body = pages[0] as { error?: unknown; persisted?: unknown; stored?: unknown; ok?: unknown; jsonrpc?: unknown; result?: { isError?: boolean } } | null;
  if (body === null || typeof body !== 'object') return true;
  return !(body.jsonrpc !== undefined && body.error !== undefined) && body.result?.isError !== true && body.ok !== false && !('refusedBy' in body) && PERSISTS.every(name => body[name] !== false);
}
export const summary = ({ status, text }: Answer): string => `${status} ${text.slice(0, 220)}`;
