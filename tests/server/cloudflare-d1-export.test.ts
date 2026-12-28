/**
 * A hosted backup's D1 export (#1455): bounded, followed by its own bookmark,
 * and never started beside an export this machine may still have running.
 *
 * The provider is a fake of its export API. A request with no bookmark starts
 * an export; one with a bookmark asks after that export. The fake refuses to
 * run forever: past `POLL_CEILING` requests it throws, so an unbounded loop
 * fails by name rather than hanging the suite.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  D1_EXPORT_CANCEL_MARGIN_MS, D1_EXPORT_DOWNLOAD_ATTEMPTS, D1_EXPORT_POLL_ATTEMPTS, D1ExportFailed, D1ExportRecordUnreadable, D1ExportUnfinished, D1ExportUnsettled,
  D1ExportStartBudget, exportD1, exportRecordPath, queryD1ReadBatch, releaseD1Export, settleD1Export, type D1ExportOptions,
} from '@myco/server/cloudflare-d1-export.js';
import { transientReadFailure } from '@myco/server/object-read.js';
import type { CloudflareFetch, OperatorLogin } from '@myco/server/cloudflare.js';

const POLL_CEILING = 5_000;

/** A download as the signed URL serves one: its body and the length it declares. */
const sized = (body: string): Response => new Response(body, { headers: { 'content-length': String(new TextEncoder().encode(body).byteLength) } });
const ACCOUNT = 'acct';
const DATABASE = 'db-1';
const ENDPOINT = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${DATABASE}/export`;

interface Job { bookmark: string; state: 'active' | 'complete' | 'error' }

/**
 * The provider's export API. `next` decides what each running export answers when asked after. `startAnswer`, when
 * set, replaces the answer to a request that starts an export — after the export has started, as a lost or
 * ambiguous answer does. `seen` is called with every request as it arrives.
 */
function provider(next: (job: Job) => Job['state'] = () => 'active') {
  const jobs: Job[] = [];
  const requests: Array<string | null> = [];
  const control: { startAnswer: (() => Response) | null; seen: (bookmark: string | null) => void } = { startAnswer: null, seen: () => {} };
  const fetch: CloudflareFetch = async (url, init) => {
    if (url.startsWith('https://signed.fixture/')) return sized(`-- export ${url.slice('https://signed.fixture/'.length)}\n`);
    expect(url).toBe(ENDPOINT);
    if (requests.length >= POLL_CEILING) throw new Error('the export was polled without end');
    const body = JSON.parse(String(init.body)) as { current_bookmark?: string };
    const bookmark = body.current_bookmark ?? null;
    requests.push(bookmark);
    control.seen(bookmark);
    let job: Job | undefined;
    if (bookmark === null) {
      job = { bookmark: `bm-${jobs.length + 1}`, state: 'active' };
      jobs.push(job);
      if (control.startAnswer !== null) return control.startAnswer();
    } else {
      job = jobs.find((j) => j.bookmark === bookmark);
      if (job === undefined) return Response.json({ success: false, errors: [{ code: 7500, message: 'no such export' }] }, { status: 400 });
      if (job.state === 'active') job.state = next(job);
    }
    const result = job.state === 'complete'
      ? { success: true, status: 'complete', at_bookmark: job.bookmark, result: { signed_url: `https://signed.fixture/${job.bookmark}` } }
      : job.state === 'error' ? { success: true, status: 'error', error: 'the export was reset' } : { success: true, status: 'active', at_bookmark: job.bookmark };
    return Response.json({ success: true, errors: [], messages: [], result });
  };
  return { fetch, jobs, requests, control, started: () => requests.filter((b) => b === null).length };
}

const login: OperatorLogin = {
  current: async () => new Headers({ Authorization: 'Bearer operator' }),
  headers: async () => new Headers({ Authorization: 'Bearer operator' }),
  refused: () => {},
};

let dir: string;
let clock: number;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-d1-export-')); clock = 1_000_000; });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** The record this machine keeps of its running export, as a test writes or reads it. */
const heldContext = (holdToken = 'hold-1') => ({ accountId: ACCOUNT, databaseId: DATABASE, recordDir: dir, holdToken });
const admissions = () => JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((name) => name.startsWith('d1-admissions-'))!), 'utf8')) as { started: number };
const recordFile = () => exportRecordPath(dir, DATABASE);
const recorded = () => JSON.parse(fs.readFileSync(recordFile(), 'utf8')) as Record<string, unknown>;
/** Whether no export this machine recorded may still run: no record, or one whose result is downloaded and held. */
const noExportRunning = () => !fs.existsSync(recordFile()) || recorded().downloaded === true;
const record = (fields: Record<string, unknown>) => fs.writeFileSync(recordFile(), JSON.stringify({ databaseId: DATABASE, tables: ['sessions'], schema: 'schema-1', ...fields }));

/** One export call, on a clock each pause moves on by a minute. */
const run = (fetch: CloudflareFetch, extra: Partial<D1ExportOptions> = {}) => exportD1({
  accountId: ACCOUNT, databaseId: DATABASE, tables: ['sessions'], output: path.join(dir, 'd1.sql'), recordDir: dir, schema: 'schema-1',
  login, fetch, now: () => clock, sleep: async () => { clock += 60_000; }, ...extra,
});

describe('an export a retry resumes', () => {
  it('persists admission before the POST, keeps uncertain and ended starts charged, and cannot reset an active hold', async () => {
    const held = heldContext();
    const budget = new D1ExportStartBudget(held);
    const api = provider(() => 'error');
    const seen: number[] = [];
    api.control.seen = (bookmark) => { if (bookmark === null) seen.push(admissions().started); };
    await expect(run(async () => { expect(admissions().started).toBe(1); throw new TypeError('lost start answer'); },
      { holdToken: held.holdToken, startBudget: budget })).rejects.toBeInstanceOf(D1ExportUnsettled);
    clock += D1_EXPORT_CANCEL_MARGIN_MS;
    await expect(run(api.fetch, { holdToken: held.holdToken, startBudget: new D1ExportStartBudget(held) })).rejects.toBeInstanceOf(D1ExportFailed);
    expect(seen).toEqual([2]);
    expect(admissions().started).toBe(2);
    await expect(run(api.fetch, { holdToken: held.holdToken, startBudget: new D1ExportStartBudget(held) })).rejects.toThrow('new D1 export limit (2) reached');
    expect(api.started()).toBe(1);
  });

  it('does not POST when the durable admission write fails or its record is damaged', async () => {
    const held = heldContext();
    const budget = new D1ExportStartBudget(held);
    const api = provider(() => 'complete');
    const renameFile = fs.renameSync.bind(fs);
    const rename = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).includes('d1-admissions-')) throw new Error('admission disk unavailable');
      renameFile(from, to);
    });
    try {
      await expect(run(api.fetch, { holdToken: held.holdToken, startBudget: budget })).rejects.toThrow('admission disk unavailable');
    } finally { rename.mockRestore(); }
    expect(api.started()).toBe(0);
    releaseD1Export({ ...held, output: path.join(dir, 'd1.sql'), login });
    const file = fs.readdirSync(dir).find((name) => name.startsWith('d1-admissions-') && name.endsWith('.json'))!;
    fs.writeFileSync(path.join(dir, file), 'damaged');
    expect(() => new D1ExportStartBudget(held)).toThrow();
    await expect(run(api.fetch, { holdToken: held.holdToken })).rejects.toThrow();
    expect(api.started()).toBe(0);
  });

  it('retains the recovery-hold export cap across the restart-1/restart-2 subprocess sequence', async () => {
    const child = fileURLToPath(new URL('./helpers/d1-export-restart-child.ts', import.meta.url));
    const phase = async (name: string) => {
      const childProcess = Bun.spawn([Bun.argv[0]!, '--no-env-file', child, dir, name], { stdout: 'pipe', stderr: 'pipe' });
      const [code, output, errors] = await Promise.all([childProcess.exited, new Response(childProcess.stdout).text(), new Response(childProcess.stderr).text()]);
      expect({ code, errors }).toEqual({ code: 0, errors: '' });
      return JSON.parse(output);
    };
    expect(await phase('restart-1')).toMatchObject({ starts: 2, recordExists: true });
    const resumed = await phase('restart-2');
    expect(resumed.starts).toBe(2);
    expect(resumed.errors.join('\n')).toContain('new D1 export limit (2) reached');
  });

  it('drives an export taken under another schema to its end, discards it, and only then starts one', async () => {
    const api = provider(() => 'complete');
    const lost: CloudflareFetch = async (url, init) => {
      if (url.startsWith('https://signed.fixture/')) throw new TypeError('fetch failed');
      return api.fetch(url, init);
    };
    await expect(run(lost)).rejects.toThrow('did not reach Cloudflare');
    await run(api.fetch, { schema: 'schema-2' });
    expect(api.requests).toEqual([null, 'bm-1', ...Array(D1_EXPORT_DOWNLOAD_ATTEMPTS - 1).fill('bm-1'), 'bm-1', null, 'bm-2']);
    expect(fs.readFileSync(path.join(dir, 'd1.sql'), 'utf8')).toBe('-- export bm-2\n');
  });
});

describe('an export whose starting request had no answer that settles it (#1455 F1)', () => {

  for (const [what, answer] of [
    ['whose answer was lost after the export started', () => { throw new TypeError('fetch failed'); }],
    ['answered 503 after the export started', () => Response.json({ success: false, errors: [{ code: 7500, message: 'internal error' }] }, { status: 503 })],
    ['answered with a body that is not the API\'s', () => new Response('<html>gateway</html>', { status: 200 })],
  ] as const) {
    it(`never sends a second, in this backup or the next, until the margin has passed: a request ${what}`, async () => {
      const api = provider(() => 'complete');
      api.control.startAnswer = answer;
      const failure = await run(api.fetch).then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(D1ExportUnsettled);
      // Not transient: the snapshot's own retry would be the second request.
      expect(transientReadFailure(failure)).toBe(false);
      expect((failure as Error).message).toContain(`no export starts here before ${new Date(1_000_000 + D1_EXPORT_CANCEL_MARGIN_MS).toISOString()}`);
      expect(recorded()).toMatchObject({ bookmark: null, startedAt: 1_000_000 });

      api.control.startAnswer = null;
      clock += D1_EXPORT_CANCEL_MARGIN_MS - 1;
      await expect(run(api.fetch)).rejects.toBeInstanceOf(D1ExportUnsettled);
      expect(api.started()).toBe(1);

      clock += 1;
      await run(api.fetch);
      expect(api.started()).toBe(2);
      expect(fs.readFileSync(path.join(dir, 'd1.sql'), 'utf8')).toBe('-- export bm-2\n');
      expect(noExportRunning()).toBe(true);
    });
  }
});

describe('a poll that does not say the export ended (#1455 F2)', () => {
  for (const [what, refusal] of [
    ['a D1 internal error', () => Response.json({ success: false, errors: [{ code: 7500, message: 'internal error' }] }, { status: 400 })],
    ['a 403 that is not an authentication error', () => Response.json({ success: false, errors: [{ code: 7403, message: 'not entitled' }] }, { status: 403 })],
    ['a 408', () => new Response('timeout', { status: 408 })],
    ['a success envelope with a failed result', () => Response.json({ success: true, result: { success: false, error: 'busy' } })],
  ] as const) {
    it(`keeps the export recorded and starts nothing on ${what}`, async () => {
      const api = provider();
      await expect(run(api.fetch, { boundMs: 60_000 })).rejects.toBeInstanceOf(D1ExportUnfinished);
      const refusing: CloudflareFetch = async (url, init) => {
        const bookmark = JSON.parse(String(init.body ?? '{}')).current_bookmark;
        if (bookmark !== undefined) { api.requests.push(bookmark); return refusal(); }
        return api.fetch(url, init);
      };
      const before = api.requests.length;
      const failure = await run(refusing).then(() => null, (error: unknown) => error as Error);
      expect(failure?.message).toContain(`was asked after ${D1_EXPORT_POLL_ATTEMPTS} times without an answer that settles it`);
      expect({ asked: api.requests.slice(before), started: api.started(), record: recorded().bookmark })
        .toEqual({ asked: Array(D1_EXPORT_POLL_ATTEMPTS).fill('bm-1'), started: 1, record: 'bm-1' });
    });
  }

  it('asks once after a record nothing has answered for past the margin, clears it when Cloudflare no longer answers for it, and starts one', async () => {
    const api = provider(() => 'complete');
    record({ bookmark: 'bm-gone', startedAt: clock - D1_EXPORT_CANCEL_MARGIN_MS - 5 * 60_000, lastPolledAt: clock - D1_EXPORT_CANCEL_MARGIN_MS });
    const lines: string[] = [];
    await run(api.fetch, { report: (line) => lines.push(line) });
    expect(api.requests).toEqual(['bm-gone', null, 'bm-1']);
    expect(lines.some((line) => line.includes('Cloudflare no longer runs it'))).toBe(true);
  });

  it('follows a record past the margin that Cloudflare still reports running, and starts nothing beside it', async () => {
    const api = provider();
    api.jobs.push({ bookmark: 'bm-live', state: 'active' });
    record({ bookmark: 'bm-live', startedAt: clock - D1_EXPORT_CANCEL_MARGIN_MS - 5 * 60_000, lastPolledAt: clock - D1_EXPORT_CANCEL_MARGIN_MS });
    await expect(run(api.fetch)).rejects.toBeInstanceOf(D1ExportUnfinished);
    expect({ requests: api.requests, started: api.started(), record: recorded().bookmark }).toEqual({ requests: ['bm-live', 'bm-live'], started: 0, record: 'bm-live' });
  });

  it('judges a record stale by its last answer, never by its start (M5)', async () => {
    const api = provider();
    api.jobs.push({ bookmark: 'bm-long', state: 'active' });
    // Started before the margin, answered for a minute ago: an export that may still run.
    record({ bookmark: 'bm-long', startedAt: clock - D1_EXPORT_CANCEL_MARGIN_MS - 10 * 60_000, lastPolledAt: clock - 60_000 });
    await expect(run(api.fetch)).rejects.toBeInstanceOf(D1ExportUnfinished);
    expect({ requests: api.requests, record: recorded().bookmark }).toEqual({ requests: ['bm-long'], record: 'bm-long' });
  });
});

describe('a record this machine cannot read (#1455 F4)', () => {
  for (const [what, body] of [['empty', ''], ['damaged', '{"bookmark":'], ['of another shape', '{"bookmark":1}']] as const) {
    it(`names the file and the remedy, and starts nothing, where it is ${what}`, async () => {
      const api = provider(() => 'complete');
      fs.writeFileSync(recordFile(), body);
      const failure = await run(api.fetch).then(() => null, (error: unknown) => error as Error);
      expect(failure).toBeInstanceOf(D1ExportRecordUnreadable);
      expect(failure!.message).toContain(recordFile());
      expect(failure!.message).toContain('delete it once none can be');
      expect(api.requests).toEqual([]);
    });
  }
});

describe('a download that fails', () => {
  it('names no signed URL in its error', async () => {
    const api = provider(() => 'complete');
    const leaking: CloudflareFetch = async (url, init) => {
      if (url.startsWith('https://signed.fixture/')) throw new TypeError(`fetch failed for ${url}`);
      return api.fetch(url, init);
    };
    const failure = await run(leaking).then(() => null, (error: unknown) => error as Error);
    expect(failure!.message).toContain('[URL omitted]');
    expect(failure!.message).not.toContain('signed.fixture');
  });
});

describe('a download that trickles, then stalls', () => {

  it('takes a fresh download from the same export where it answers one, and never counts a total time against the download', async () => {
    const api = provider(() => 'complete');
    let asked = 0;
    const fetch: CloudflareFetch = async (url, init) => {
      if (url === ENDPOINT) {
        // Asked after again once its first download lapsed, the export answers a fresh one.
        const answer = await api.fetch(url, init);
        asked += 1;
        if (asked < 3) return answer;
        return Response.json({ success: true, errors: [], result: { success: true, status: 'complete', at_bookmark: 'bm-1', result: { signed_url: 'https://signed.fixture/bm-1?fresh' } } });
      }
      if (!url.endsWith('?fresh')) return new Response(null, { status: 403 });
      // Slow but never stalled: each byte arrives inside the stall, the whole takes several stalls' time.
      const bytes = new TextEncoder().encode('-- slow\n');
      let at = 0;
      return new Response(new ReadableStream({
        async pull(controller) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (at >= bytes.byteLength) { controller.close(); return; }
          controller.enqueue(bytes.slice(at, at + 1));
          at += 1;
        },
      }), { status: 200, headers: { 'content-length': String(bytes.byteLength) } });
    };
    await run(fetch, { stallMs: 40, pollMs: 0 });
    expect(fs.statSync(path.join(dir, 'd1.sql')).mode & 0o777).toBe(0o600);
    expect({ output: fs.readFileSync(path.join(dir, 'd1.sql'), 'utf8'), started: api.started(), requests: api.requests })
      .toEqual({ output: '-- slow\n', started: 1, requests: [null, 'bm-1', 'bm-1'] });
  });
});

describe('a download served encoded anyway', () => {
  const sql = "CREATE TABLE t(v TEXT);\nINSERT INTO t VALUES('whole');\n";
  for (const [encoding, compress] of [['gzip', gzipSync]] as const) {

    for (const length of ['whole', 'cut', 'missing'] as const) {
      it(`never publishes a cut ${encoding} export with ${length} declared length`, async () => {
        const api = provider(() => 'complete');
        const bytes = compress(sql);
        const cut = bytes.subarray(0, Math.floor(bytes.length / 2));
        const ranges: Array<string | null> = [];
        const reports: string[] = [];
        const fetch: CloudflareFetch = async (url, init) => {
          if (!url.startsWith('https://signed.fixture/')) return api.fetch(url, init);
          ranges.push(new Headers(init.headers).get('range'));
          return new Response(cut, { headers: { 'content-encoding': encoding, etag: '"compressed"',
            ...(length === 'missing' ? {} : { 'content-length': String(length === 'whole' ? bytes.length : cut.length) }) } });
        };
        const failure = await run(fetch, { pollMs: 0, report: (message) => reports.push(message) }).then(() => null, (error: unknown) => error);
        expect(transientReadFailure(failure)).toBe(true);
        expect(ranges).toEqual(Array(D1_EXPORT_DOWNLOAD_ATTEMPTS).fill(null));
        expect(fs.existsSync(path.join(dir, 'd1.sql'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 'd1.sql.part'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 'd1.sql.part.decoded'))).toBe(false);
        expect(recorded().downloaded).not.toBe(true);
        expect(api.started()).toBe(1);
        if (length === 'whole') expect(reports.join('\n')).toContain(`ended at ${cut.length} of ${bytes.length} bytes`);
        if (length === 'missing') expect(reports.join('\n')).toContain('declared no length');
      });
    }
  }

  it('rejects a gzip export cut between complete members before missing rows can become a snapshot', async () => {
    const api = provider(() => 'complete');
    const prefix = gzipSync(sql);
    const complete = Buffer.concat([prefix, gzipSync("INSERT INTO t VALUES('second');\n")]);
    const fetch: CloudflareFetch = (url, init) => url.startsWith('https://signed.fixture/')
      ? Promise.resolve(new Response(prefix, { headers: { 'content-encoding': 'gzip', 'content-length': String(complete.length) } }))
      : api.fetch(url, init);
    const failure = await run(fetch, { pollMs: 0 }).then(() => null, (error: unknown) => error);
    expect(transientReadFailure(failure)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'd1.sql'))).toBe(false);
    expect(recorded().downloaded).not.toBe(true);
  });
});

/** A download fake: `answers[n]` serves the n-th request, and every request's range and If-Range are recorded. */
function servedInTurn(api: ReturnType<typeof provider>, answers: Array<(range: string | null) => Response>) {
  const asked: Array<{ range: string | null; ifRange: string | null }> = [];
  const fetch: CloudflareFetch = async (url, init) => {
    if (!url.startsWith('https://signed.fixture/')) return api.fetch(url, init);
    const headers = new Headers(init.headers);
    asked.push({ range: headers.get('range'), ifRange: headers.get('if-range') });
    return answers[Math.min(asked.length - 1, answers.length - 1)]!(headers.get('range'));
  };
  return { fetch, asked };
}
const WHOLE = new TextEncoder().encode('-- export bm-1, twenty\n');
/** The first `n` bytes of the whole, then a clean close short of the declared length. */
const cutAt = (n: number, headers: Record<string, string> = {}) => () =>
  new Response(new ReadableStream({ start(c) { c.enqueue(WHOLE.slice(0, n)); c.close(); } }), { headers: { 'content-length': String(WHOLE.byteLength), etag: '"fixture"', ...headers } });
const whole = (headers: Record<string, string> = {}) => () => new Response(WHOLE, { headers: { 'content-length': String(WHOLE.byteLength), etag: '"fixture"', ...headers } });
const ranged = (start: number, total: number, headers: Record<string, string> = {}) => () =>
  new Response(WHOLE.slice(start), { status: 206, headers: { 'content-range': `bytes ${start}-${WHOLE.byteLength - 1}/${total}`, etag: '"fixture"', ...headers } });

describe('a resumed download that does not match what it resumes', () => {
  const output = () => fs.readFileSync(path.join(dir, 'd1.sql'), 'utf8');

  it('refuses a range that starts anywhere but where its bytes stopped, and starts again from the first byte rather than splicing', async () => {
    const api = provider(() => 'complete');
    const served = servedInTurn(api, [cutAt(8), ranged(5, WHOLE.byteLength), whole()]);
    await run(served.fetch, { pollMs: 0 });
    expect({ output: output(), ranges: served.asked.map((a) => a.range) }).toEqual({ output: '-- export bm-1, twenty\n', ranges: [null, 'bytes=8-', null] });
  });

  it('starts again where the range comes from an object of another length', async () => {
    const api = provider(() => 'complete');
    const served = servedInTurn(api, [cutAt(8, { etag: '"v1"' }), ranged(8, WHOLE.byteLength + 5, { etag: '"v1"' }), whole({ etag: '"v1"' })]);
    await run(served.fetch, { pollMs: 0 });
    expect({ output: output(), ranges: served.asked.map((a) => a.range) }).toEqual({ output: '-- export bm-1, twenty\n', ranges: [null, 'bytes=8-', null] });
  });

  it('never appends a range to an encoded answer, and drops an encoded partial file its stream broke off', async () => {
    const api = provider(() => 'complete');
    // Its first bytes are written before the connection breaks off.
    const broken = () => new Response(new ReadableStream({ start(c) { c.enqueue(WHOLE.slice(0, 4)); }, pull(c) { c.error(new TypeError('fetch failed')); } }), { headers: { 'content-encoding': 'gzip', 'content-length': String(WHOLE.length) } });
    const served = servedInTurn(api, [cutAt(8), ranged(8, WHOLE.byteLength, { 'content-encoding': 'gzip' }), broken, whole()]);
    await run(served.fetch, { pollMs: 0 });
    expect({ output: output(), ranges: served.asked.map((a) => a.range) }).toEqual({ output: '-- export bm-1, twenty\n', ranges: [null, 'bytes=8-', null, null] });
  });
});

describe('an export this machine already downloaded', () => {
  const sqlFile = () => path.join(dir, 'd1.sql');
  const unasked: CloudflareFetch = async () => { throw new Error('a downloaded export asks nothing of Cloudflare'); };
  const resultOf = (text: string) => ({ bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') });

  it('is discarded when its SQL is torn, changed or unrecorded, never built into a snapshot', async () => {
    for (const [what, written, result] of [
      ['torn', '-- ke', resultOf('-- kept\n')],
      ['changed at the same size', '-- kepT\n', resultOf('-- kept\n')],
      ['downloaded before its digest was recorded', '-- kept\n', undefined],
    ] as const) {
      const reports: string[] = [];
      record({ bookmark: 'bm-kept', startedAt: clock - 60_000, lastPolledAt: clock - 60_000, downloaded: true, ...(result === undefined ? {} : { result }) });
      fs.writeFileSync(sqlFile(), written);
      const settled = await settleD1Export({ accountId: ACCOUNT, databaseId: DATABASE, output: sqlFile(), recordDir: dir, login, fetch: unasked, now: () => clock, sleep: async () => {}, report: (line) => reports.push(line) });
      expect({ what, settled, record: fs.existsSync(recordFile()), sql: fs.existsSync(sqlFile()) }).toEqual({ what, settled: null, record: false, sql: false });
      expect(reports.join('\n')).toContain('no longer whole as downloaded');
    }
  });

  it('is taken only by a capture under the hold it was taken under; another hold exports afresh', async () => {
    record({ bookmark: 'bm-kept', startedAt: clock - 60_000, lastPolledAt: clock - 60_000, downloaded: true, result: resultOf('-- kept\n'), holdToken: 'hold-old' });
    fs.writeFileSync(sqlFile(), '-- kept\n');
    const p = provider(() => 'complete');
    const reports: string[] = [];
    await run(p.fetch, { holdToken: 'hold-new', startBudget: new D1ExportStartBudget(heldContext('hold-new')), report: (line) => reports.push(line) });
    expect(p.started()).toBe(1);
    expect(reports.join('\n')).toContain('taken under another recovery hold');
    expect(recorded()).toMatchObject({ holdToken: 'hold-new', result: resultOf('-- export bm-1\n') });
  });
});

describe('a read of the source database over the operator login', () => {
  const rows = (results: unknown[]) => Response.json({ success: true, errors: [], result: [{ success: true, results }] });
  const context = (fetch: CloudflareFetch, extra: { login?: OperatorLogin; pauses?: number[] } = {}) => ({
    accountId: ACCOUNT, databaseId: DATABASE, output: path.join(dir, 'd1.sql'), recordDir: dir,
    login: extra.login ?? login, fetch, sleep: async (ms: number) => { extra.pauses?.push(ms); },
  });

  it('refuses a partial batch answer instead of reporting incomplete status', async () => {
    const fetch:CloudflareFetch=async()=>rows([{value:'first'}]);
    await expect(queryD1ReadBatch(context(fetch),[
      {sql:'SELECT 1',params:[]},{sql:'SELECT 2',params:[]},
    ])).rejects.toMatchObject({transient:false});
  });
});
