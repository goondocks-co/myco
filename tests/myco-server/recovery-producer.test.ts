/**
 * The producer's stage machine, over a checkpoint and ports a test supplies: what it advances, what it refuses, and
 * what it never claims. No provider, no workerd; the runtime behaviour of the checkpoint object and the clock's
 * continuation is proven separately under wrangler dev.
 */
import type { InventoryObject, RecoveryOmission } from '@myco-server-worker/core/recovery-objects.js';
import { expect, it } from 'bun:test';
import { ADVANCING_STAGES, continueAttempt, exportWait, freshScan, PRODUCER_LIMITS, TransientProducerFailure, type AttemptCheckpoint, type AttemptObject, type AttemptPart, type AttemptState, type CopyAnswer, type ExportAnswer, type PortFailure, type ProducerPorts, type RangeAnswer, type ScanProgress, type UnsettledExport } from '@myco-server-worker/core/recovery-producer.js';
import { newInventoryProgress, type InventoryProgress } from '@myco-server-worker/core/recovery-inventory.js';

const digestOf = async (bytes: Uint8Array): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
};

/** A checkpoint in memory, with the same durability rules the hosted object's storage gives the real one. */
function checkpoint(initial: Partial<AttemptState> = {}): AttemptCheckpoint & {
  state: AttemptState; held: AttemptPart[]; signed: string | null; staged: AttemptObject[]; earlier: UnsettledExport | null;
} {
  const fresh = newInventoryProgress();
  const state: AttemptState = {
    id: 1, stage: 'export', prefix: 'staging/1', startedAt: 0, error: null, attempts: 0, bookmark: null, polls: 0,
    exportStartedAt: null, exportCompletedAt: null, exportRequestedAt: null, exportAnsweredAt: null, reExports: 0, sqlBytes: null, sqlEtag: null, uploadId: null,
    downloadOffset: 0, reconcileOffset: 0, reconciled: 0, tables: ['sessions'], captured: {},
    inventoryStartedAt: null, inventoryParts: 0, inventoryBytes: 0, inventoryScan: fresh.scan, inventoryScanBytes: '',
    inventoryDigest: null, databaseSha256: null, databaseBytes: null, copyStartedAt: null, completedAt: null,
    admission: { source: { target: 'cloudflare', locator: 'account-1/database-1' }, startedAt: '1970-01-01T00:00:00.000Z', schema: { sha256: 'c'.repeat(64), bytes: 1 }, configuration: {}, credentialsRequired: [] },
    ...freshScan(), ...initial,
  };
  const store = {
    state,
    held: [] as AttemptPart[],
    signed: null as string | null,
    // A fresh object per read, as the hosted checkpoint's row reader answers: an update never reaches a state a
    // caller already holds.
    open: () => ((ADVANCING_STAGES as readonly string[]).includes(store.state.stage) ? { ...store.state } : null),
    update: (_id: number, fields: Partial<AttemptState>) => { Object.assign(store.state, fields); },
    parts: () => [...store.held].sort((left, right) => left.part - right.part),
    recordPart: (_id: number, part: AttemptPart, downloadOffset: number, progress: ScanProgress) => {
      store.held = [...store.held.filter((held) => held.part !== part.part), part];
      Object.assign(store.state, progress, { downloadOffset, inFlight: null, attempts: 0, error: null });
    },
    clearParts: () => { store.held = []; },
    // The objects live beside the attempt, one to a row, as the hosted checkpoint keeps them.
    staged: [] as AttemptObject[],
    recordInventory: (_id: number, progress: InventoryProgress, objects: readonly InventoryObject[]) => {
      for (const object of objects) {
        const already = store.staged.find((held) => held.key === object.key);
        if (already === undefined) store.staged.push({ ...object, stagedSha256: null, stagedBytes: null });
        else Object.assign(already, { bytes: object.bytes, sha256: object.sha256 });
      }
      Object.assign(store.state, {
        inventoryParts: progress.parts, inventoryBytes: progress.bytes, inventoryScan: progress.scan,
        inventoryScanBytes: progress.scanBytes, inventoryDigest: progress.digest, attempts: 0, error: null,
      });
    },
    pendingObjects: (_id: number, limit: number) => store.staged.filter((held) => held.stagedSha256 === null && held.omission === undefined).slice(0, limit),
    recordOmitted: (_id: number, omission: RecoveryOmission) => {
      const object = store.staged.find(held => held.key === omission.key);
      if (object !== undefined) object.omission = omission.reason;
    },
    recordCopied: (_id: number, key: string, staged: { sha256: string; bytes: number }) => {
      const held = store.staged.find((object) => object.key === key);
      if (held !== undefined) Object.assign(held, { stagedSha256: staged.sha256, stagedBytes: staged.bytes });
    },
    objects: () => [...store.staged].sort((left, right) => (left.key < right.key ? -1 : 1)),
    objectCounts: () => ({
      registered: store.staged.length,
      staged: store.staged.filter((held) => held.stagedSha256 !== null).length,
      omitted: store.staged.filter(held => held.omission !== undefined).length,
    }),
    signedUrl: async () => store.signed,
    setSignedUrl: async (_id: number, url: string | null) => { store.signed = url; },
    // An earlier attempt's export whose end none of its answers showed, as the hosted checkpoint's other rows hold one.
    earlier: null as UnsettledExport | null,
    unsettledExport: (): UnsettledExport | null => (store.state.exportRequestedAt === null
      ? store.earlier
      : { attempt: store.state.id, requestedAt: store.state.exportRequestedAt, answeredAt: store.state.exportAnsweredAt, bookmark: store.state.bookmark }),
    noteUnsettled: (attempt: number, outcome: { running: number } | 'settled') => {
      if (attempt === store.state.id) {
        Object.assign(store.state, outcome === 'settled' ? { exportRequestedAt: null } : { exportAnsweredAt: outcome.running });
      } else if (store.earlier !== null && store.earlier.attempt === attempt) {
        store.earlier = outcome === 'settled' ? null : { ...store.earlier, answeredAt: outcome.running };
      }
    },
  };
  return store;
}

interface PortOptions {
  exports?: ExportAnswer[];
  ranges?: RangeAnswer[];
  completeUpload?: () => Promise<{ bytes: number } | null>;
  storedRange?: ProducerPorts['readStoredRange'];
  storedSize?: () => Promise<number | null>;
  now?: () => number;
  stagedParts?: (prefix: string, offset: number, bytes: number) => Promise<Uint8Array | null>;
  copyObject?: (prefix: string, key: string, expected: { bytes: number; sha256: string | null }) => Promise<CopyAnswer>;
  stagingFiles?: Record<string, string>;
}

function ports(options: PortOptions = {}) {
  const calls = {
    polls: 0, ranges: 0, aborted: 0, completed: 0, parts: [] as number[], staged: [] as string[],
    reads: [] as number[], copies: [] as string[], written: {} as Record<string, string>,
  };
  const exports = [...(options.exports ?? [])];
  const ranges = [...(options.ranges ?? [])];
  const port: ProducerPorts = {
    now: options.now ?? (() => 0),
    async pollExport() {
      calls.polls += 1;
      const next = exports.shift();
      if (next === undefined) throw new Error('the test supplied no further export answer');
      return next;
    },
    async readRange() {
      calls.ranges += 1;
      const next = ranges.shift();
      if (next === undefined) throw new Error('the test supplied no further range answer');
      return next;
    },
    async beginUpload() { return 'upload-1'; },
    async writePart(_prefix, _uploadId, part, body) {
      calls.parts.push(part);
      const bytes = body instanceof Uint8Array ? body : new Uint8Array();
      return { sha256: await digestOf(bytes), etag: `etag-${part}` };
    },
    completeUpload: options.completeUpload ?? (async () => { calls.completed += 1; return { bytes: 8 }; }),
    async abortUpload() { calls.aborted += 1; },
    readStoredRange: options.storedRange ?? (async () => null),
    storedSize: options.storedSize ?? (async () => null),
    async writeStagingFile(_prefix, name, body) { calls.staged.push(name); calls.written[name] = body; },
    async readStagingFile(_prefix, name) { return calls.written[name] ?? options.stagingFiles?.[name] ?? null; },
    async readStagedPart(prefix, offset, bytes) {
      calls.reads.push(offset);
      if (options.stagedParts === undefined) throw new Error('the test supplied no staged export');
      return options.stagedParts(prefix, offset, bytes);
    },
    digest: (bytes) => digestOf(bytes),
    async copyObject(prefix, { key }, expected) {
      calls.copies.push(key);
      if (expected.bytes === null) throw new Error('fixture object size is unknown');
      const known = { ...expected, bytes: expected.bytes };
      if (options.copyObject !== undefined) return options.copyObject(prefix, key, known);
      return { status: 'copied', sha256: known.sha256 ?? await digestOf(body(7, known.bytes)), bytes: known.bytes };
    },
  };
  return { port, calls };
}

const body = (value: number, length = 4): Uint8Array<ArrayBuffer> => new Uint8Array(length).fill(value);
const range = (bytes: Uint8Array, total: number, etag = 'w/"one"'): RangeAnswer =>
  ({ status: 'part', bytes, length: bytes.byteLength, total, etag });
const failure = (cause: PortFailure['cause'], status: number | null, transient: boolean): PortFailure => ({ cause, status, transient });
async function finishDownload(state: AttemptCheckpoint, port: ProducerPorts, limits = PRODUCER_LIMITS) {
  for (let step = 0; step < 10; step += 1) {
    const report = await continueAttempt(state, port, limits);
    if (report.stage !== 'download' || report.error !== undefined) return report;
  }
  throw new Error('download did not settle');
}

it('bounds a hung part and fences its late result before another continuation resumes the same part', async () => {
  const state = checkpoint({ stage: 'download', sqlBytes: 8, uploadId: 'upload-1', downloadOffset: 4 });
  state.signed = 'https://signed/one';
  state.held = [{ part: 1, bytes: 4, sha256: await digestOf(body(1)), etag: 'etag-1' }];
  const streamed = (): RangeAnswer => ({ status: 'part', bytes: new Blob([body(2)]).stream(), length: 4, total: 8, etag: 'w/"one"' });
  const { port } = ports({ ranges: [streamed(), streamed()], now: () => 0 });
  let land!: (result: { sha256: string; etag: string }) => void;
  port.writePart = () => new Promise(resolve => { land = resolve; });
  const limits = { ...PRODUCER_LIMITS, partBytes: 4, requestMs: 20 };
  const report = await continueAttempt(state, port, limits);
  expect(report.error).toBe('provider_unavailable');
  expect(state.state.downloadOffset).toBe(4);
  expect(state.held).toHaveLength(1);
  expect(state.state.inFlight?.name).toBe('upload part 2');
  land({ sha256: await digestOf(body(2)), etag: 'late' });
  await Bun.sleep(5);
  expect(state.held).toHaveLength(1);
  port.writePart = async (_prefix, upload, number) => {
    expect([upload, number]).toEqual(['upload-1', 2]);
    return { sha256: await digestOf(body(2)), etag: 'timely' };
  };
  await continueAttempt(state, port, limits);
  expect(state.held.map(part => part.etag)).toEqual(['etag-1', 'timely']);
  expect(state.state.downloadOffset).toBe(8);
});

it('refuses a late gone answer before it can abort the upload a later continuation resumes', async () => {
  const state = checkpoint({ stage: 'download', sqlBytes: 8, uploadId: 'upload-1' });
  state.signed = 'https://signed/one';
  const { port, calls } = ports();
  let land!: (answer: RangeAnswer) => void;
  port.readRange = () => new Promise(resolve => { land = resolve; });
  const report = await continueAttempt(state, port, { ...PRODUCER_LIMITS, requestMs: 20 });
  expect(report.error).toBe('provider_unavailable');
  land({ status: 'gone' });
  await Bun.sleep(5);
  expect(calls.aborted).toBe(0);
  expect(state.signed).toBe('https://signed/one');
  expect(state.state.stage).toBe('download');
});

it('cleans the current upload and names its operation when a newly allocated part throws terminally', async () => {
  const state = checkpoint({ stage: 'download' });
  state.signed = 'https://signed/one';
  const { port, calls } = ports({ ranges: [range(body(1), 8)] });
  port.writePart = async () => { throw new Error('fixture failure'); };
  const logged: string[] = [];
  const original = console.log;
  console.log = line => { logged.push(String(line)); };
  try {
    const report = await continueAttempt(state, port, { ...PRODUCER_LIMITS, maxTransient: 1 });
    expect(report.error).toBe('internal');
    expect(calls.aborted).toBe(1);
    expect(state.state.uploadId).toBeNull();
    expect(logged.map(line => JSON.parse(line)).find(event => event.kind === 'recovery_attempt_failed'))
      .toMatchObject({ operation: 'upload part 1', uploadAborted: true });
  } finally { console.log = original; }
});

it('reconciles a completion interrupted after its commit, and refuses a same-size corruption', async () => {
  const parts = [
    { part: 1, bytes: 4, sha256: await digestOf(body(1)), etag: 'etag-1' },
    { part: 2, bytes: 4, sha256: await digestOf(body(2)), etag: 'etag-2' },
  ];
  const reconciled = checkpoint({ stage: 'download', sqlBytes: 8, uploadId: 'upload-1', downloadOffset: 8 });
  reconciled.held = [...parts];
  const good = ports({
    completeUpload: async () => null,
    storedRange: async (_prefix, offset) => ({ sha256: parts[offset === 0 ? 0 : 1]!.sha256 }),
    storedSize: async () => 8,
  });
  const report = await finishDownload(reconciled, good.port);
  expect([report.stage, reconciled.state.reconciled]).toEqual(['inventory', 1]);

  const corrupted = checkpoint({ stage: 'download', sqlBytes: 8, uploadId: 'upload-1', downloadOffset: 8 });
  corrupted.held = [...parts];
  const bad = ports({
    completeUpload: async () => null,
    storedRange: async (_prefix, offset) => ({ sha256: offset === 0 ? parts[0]!.sha256 : await digestOf(body(9)) }),
    storedSize: async () => 8,
  });
  const refusal = await finishDownload(corrupted, bad.port);
  expect(refusal.stage).toBe('failed');
  expect(refusal.error).toBe('staging_unreconciled');
});

it('re-exports when the signed download is gone, and refuses one that cannot be read by range', async () => {
  const lost = checkpoint({ stage: 'download', sqlBytes: 8, uploadId: 'upload-1', downloadOffset: 0 });
  lost.signed = 'https://signed/expired';
  const gone = ports({ ranges: [{ status: 'gone' }] });
  const report = await continueAttempt(lost, gone.port, PRODUCER_LIMITS);
  expect([report.stage, lost.state.reExports, lost.state.sqlBytes, gone.calls.aborted]).toEqual(['export', 1, null, 1]);
  expect(lost.signed).toBeNull();

  const unranged = checkpoint({ stage: 'download', sqlBytes: null, uploadId: null });
  unranged.signed = 'https://signed/whole';
  const whole = ports({ ranges: [{ status: 'unranged' }] });
  const refused = await continueAttempt(unranged, whole.port, PRODUCER_LIMITS);
  expect(refused.stage).toBe('failed');
  expect(refused.error).toBe('download_unranged');
});

it('refuses an export whose bytes changed between ranged reads', async () => {
  const state = checkpoint({ stage: 'download', sqlBytes: 8, sqlEtag: 'w/"one"', uploadId: 'upload-1', downloadOffset: 4 });
  state.signed = 'https://signed/one';
  state.held = [{ part: 1, bytes: 4, sha256: await digestOf(body(1)), etag: 'etag-1' }];
  const { port } = ports({ ranges: [range(body(2), 12, 'w/"two"')] });
  const report = await continueAttempt(state, port, { ...PRODUCER_LIMITS, partBytes: 4 });
  expect(report.stage).toBe('failed');
  expect(report.error).toBe('download_changed');
});

it('carries neither provider text nor an exception message into a status or a log', async () => {
  const marker = 'private-marker-not-a-real-credential';
  const logged: string[] = [];
  const original = console.log;
  console.log = (line: string) => { logged.push(String(line)); };
  try {
    const state = checkpoint({ stage: 'download', sqlBytes: 8, uploadId: 'upload-1' });
    state.signed = `https://signed/one?token=${marker}`;
    const { port } = ports({ ranges: [{ status: 'error', failure: failure('http', 403, false) }] });
    const refused = await continueAttempt(state, port, PRODUCER_LIMITS);
    expect([refused.stage, refused.error]).toEqual(['failed', 'download_changed']);

    // An exception a port throws is classified, never quoted: one bounded attempt, then a terminal refusal.
    const thrown = checkpoint({ stage: 'download', sqlBytes: 8, uploadId: 'upload-1', attempts: 1 });
    thrown.signed = 'https://signed/two';
    const { port: throwing } = ports();
    throwing.readRange = async () => { throw new Error(`the provider said ${marker}`); };
    const interrupted = await continueAttempt(thrown, throwing, { ...PRODUCER_LIMITS, maxTransient: 3 });
    expect([interrupted.stage, interrupted.error, thrown.state.attempts]).toEqual(['download', undefined, 2]);
    const internal = await continueAttempt(thrown, throwing, { ...PRODUCER_LIMITS, maxTransient: 3 });
    expect([internal.stage, internal.error]).toEqual(['failed', 'internal']);
    expect(JSON.stringify([refused, interrupted, internal, thrown.state, state.state])).not.toContain(marker);
  } finally { console.log = original; }
  expect(logged.length).toBeGreaterThan(0);
  expect(logged.join('\n')).not.toContain(marker);
  // Every value a log carries is a number, a boolean, or one of the fixed names the producer may report.
  const fixed = new Set([
    'recovery_attempt_failed', 'recovery_attempt_transient', 'recovery_attempt_interrupted', 'recovery_export_unsettled', 'export_unsettled', 'export_unanswered',
    'recovery_inventory_read', 'recovery_staging_completed',
    'export', 'download', 'inventory', 'copy', 'downloaded', 'complete', 'failed',
    'provider_unavailable', 'provider_refused', 'provider_unexpected', 'export_failed', 'export_not_offered', 'export_unparsable',
    'download_unranged', 'download_changed', 'download_lost', 'staging_unreconciled', 'schema_disagrees', 'internal',
    'export_stalled', 'staging_changed', 'inventory_disagrees', 'inventory_unreadable', 'inventory_oversize',
    'object_missing', 'object_changed', 'staging_incomplete',
    'source read', 'transport', 'http', 'provider', 'protocol', 'encoding', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'other',
  ]);
  for (const line of logged) {
    for (const [key, value] of Object.entries(JSON.parse(line) as Record<string, unknown>)) {
      const allowed = typeof value === 'number' || typeof value === 'boolean' || (typeof value === 'string' && fixed.has(value));
      expect({ key, value, allowed }).toEqual({ key, value, allowed: true });
    }
  }
});

it('resumes after a staging store failure worth another attempt, and fails once the bound is spent', async () => {
  const held = [{ part: 1, bytes: 4, sha256: await digestOf(body(1)), etag: 'etag-1' }];
  const overload = () => new TransientProducerFailure({ cause: 'storage', status: null, transient: true });

  // One overloaded write, then the store takes it: the attempt keeps its recorded part and reaches a staged export.
  const state = checkpoint({ stage: 'download', sqlBytes: 8, sqlEtag: 'w/"one"', uploadId: 'upload-1', downloadOffset: 4 });
  state.signed = 'https://signed/one';
  state.held = [...held];
  const { port } = ports({ ranges: [range(body(2), 8), range(body(2), 8)] });
  let refusals = 1;
  const flaky: ProducerPorts = {
    ...port,
    async writePart(prefix, uploadId, part, bytes, length, signal) {
      if (refusals-- > 0) throw overload();
      return port.writePart(prefix, uploadId, part, bytes, length, signal);
    },
  };
  const spent = await continueAttempt(state, flaky, { ...PRODUCER_LIMITS, partBytes: 4, maxTransient: 3 });
  expect([spent.stage, spent.error, spent.nextInMs, state.state.attempts]).toEqual(['download', 'provider_unavailable', 1_000, 1]);
  expect(state.held.map((part) => part.part)).toEqual([1]);
  const resumed = await finishDownload(state, flaky, { ...PRODUCER_LIMITS, partBytes: 4, maxTransient: 3 });
  expect([resumed.stage, state.state.downloadOffset, state.held.length]).toEqual(['inventory', 8, 2]);

  // A store that stays overloaded ends the attempt at its bound, with a reason from the closed set.
  const exhausted = checkpoint({ stage: 'download', sqlBytes: 8, sqlEtag: 'w/"one"', uploadId: 'upload-1', downloadOffset: 4, attempts: 1 });
  exhausted.signed = 'https://signed/one';
  exhausted.held = [...held];
  const { port: base } = ports({ ranges: [range(body(2), 8)] });
  const refusing: ProducerPorts = { ...base, async writePart() { throw overload(); } };
  const ended = await continueAttempt(exhausted, refusing, { ...PRODUCER_LIMITS, partBytes: 4, maxTransient: 2 });
  expect([ended.stage, ended.error, exhausted.state.error]).toEqual(['failed', 'provider_unavailable', 'provider_unavailable']);
});

it('follows an export it holds through a refusal that does not say it ended, and never starts another beside it (#1480)', async () => {
  for (const refusal of [
    { status: 'error', bookmark: 'b1', failure: failure('provider', 200, false) },
    { status: 'error', bookmark: 'b1', failure: failure('http', 400, false) },
    { status: 'error', bookmark: 'b1', failure: failure('protocol', null, false) },
    { status: 'refused', failure: failure('http', 403, false) },
  ] as ExportAnswer[]) {
    const state = checkpoint({ stage: 'export', bookmark: 'b1', polls: 1, exportStartedAt: 0, exportRequestedAt: 0, exportAnsweredAt: 0 });
    const asked: Array<string | null> = [];
    const { port } = ports({ exports: [refusal, refusal] });
    const polled = port.pollExport;
    port.pollExport = async (bookmark) => { asked.push(bookmark); return polled(bookmark); };
    const limits = { ...PRODUCER_LIMITS, maxTransient: 2 };
    const first = await continueAttempt(state, port, limits);
    // Spent from the attempt's transient bound; the export stays followed by its bookmark.
    expect([first.stage, first.error, state.state.bookmark, state.state.reExports, state.state.attempts]).toEqual(['export', 'provider_unavailable', 'b1', 0, 1]);
    const second = await continueAttempt(state, port, limits);
    expect([second.stage, second.error]).toEqual(['failed', 'provider_unavailable']);
    // Never a fresh request, and the export stays recorded as one that may still run.
    expect({ asked, requested: state.state.exportRequestedAt }).toEqual({ asked: ['b1', 'b1'], requested: 0 });
  }
});

it('closes a bookmarkless attempt without resending its start, then lets a new attempt start (#1480)', async () => {
  for (const [what, first] of [
    ['an answer that never arrived', { status: 'error', bookmark: null, failure: failure('transport', null, true) }],
    ['a 503 after the request landed', { status: 'error', bookmark: null, failure: failure('http', 503, true) }],
  ] as const) {
    const state = checkpoint();
    let clock = 0;
    const { port, calls } = ports({ exports: [first as ExportAnswer, { status: 'running', bookmark: 'b2' }], now: () => clock });
    const limits = { ...PRODUCER_LIMITS, maxPollsPerStep: 1, exportPollMs: 10 * PRODUCER_LIMITS.exportStaleMs };
    const lost = await continueAttempt(state, port, limits);
    expect([what, lost.stage, lost.error, calls.polls, state.state.exportRequestedAt]).toEqual([what, 'export', 'provider_unavailable', 1, 0]);

    clock = limits.exportStaleMs - 1;
    const waiting = await continueAttempt(state, port, limits);
    // No request is sent; the attempt looks again within the recheck interval, and does not claim the source paused.
    expect([what, waiting.stage, waiting.progressed, waiting.nextInMs, waiting.sourcePaused, calls.polls]).toEqual([what, 'export', false, 1, false, 1]);

    clock = limits.exportStaleMs;
    const closed = await continueAttempt(state, port, limits);
    expect([what, closed.stage, closed.error, calls.polls]).toEqual([what, 'failed', 'export_unanswered', 1]);
    const next = checkpoint({ id: 2 });
    next.earlier = state.unsettledExport();
    const again = await continueAttempt(next, port, limits);
    expect([what, again.stage, calls.polls, next.state.bookmark, next.state.exportRequestedAt]).toEqual([what, 'export', 2, 'b2', limits.exportStaleMs]);
  }
});

it('keeps one export budget across restarts, and spends it once', async () => {
  const state = checkpoint({ stage: 'export', bookmark: 'b1', exportStartedAt: 0, exportAbsentAt: 0, polls: 1 });
  let clock = 95;
  const refusal: ExportAnswer = { status: 'ended', bookmark: 'b1', absent: true };
  const running: ExportAnswer = { status: 'running', bookmark: 'b2' };
  const { port } = ports({ exports: [refusal, running], now: () => clock });
  const limits = { ...PRODUCER_LIMITS, exportPollMs: 100, exportAbsentConfirmMs: 1, maxPollsPerStep: 1 };

  const restarted = await continueAttempt(state, port, limits);
  expect([restarted.stage, state.state.exportStartedAt, state.state.reExports]).toEqual(['export', 0, 1]);

  clock = 101;
  const ended = await continueAttempt(state, port, limits);
  expect([ended.stage, ended.error, ended.sourcePaused]).toEqual(['failed', 'export_stalled', false]);
});

it('asks once after an earlier attempt\'s export past the window before it starts another, and waits while it still runs (#1484)', async () => {
  const stale = PRODUCER_LIMITS.exportStaleMs;
  for (const [what, probe, posts] of [
    ['still running', { status: 'running', bookmark: 'b-old' }, 0],
    ['ended', { status: 'ended', bookmark: 'b-old' }, 1],
    ['answered with nothing that settles it', { status: 'error', bookmark: 'b-old', failure: failure('http', 400, false) }, 1],
  ] as const) {
    const state = checkpoint({ id: 2 });
    state.earlier = { attempt: 1, requestedAt: 0, answeredAt: 10, bookmark: 'b-old' };
    const clock = 10 + stale;
    const asked: Array<string | null> = [];
    const { port } = ports({ exports: [probe as ExportAnswer, { status: 'running', bookmark: 'b-new' }], now: () => clock });
    const polled = port.pollExport;
    port.pollExport = async (bookmark) => { asked.push(bookmark); return polled(bookmark); };
    const report = await continueAttempt(state, port, { ...PRODUCER_LIMITS, maxPollsPerStep: 2 });
    expect({ what, asked: asked.slice(0, 1), fresh: asked.filter((b) => b === null).length }).toEqual({ what, asked: ['b-old'], fresh: posts });
    if (posts === 0) {
      // Waited on, and its window starts again from this answer.
      expect({ what, stage: report.stage, progressed: report.progressed, earlier: state.earlier }).toEqual({ what, stage: 'export', progressed: false, earlier: { attempt: 1, requestedAt: 0, answeredAt: clock, bookmark: 'b-old' } });
    } else {
      expect({ what, earlier: state.earlier as unknown, bookmark: state.state.bookmark }).toEqual({ what, earlier: null, bookmark: 'b-new' });
    }
  }
});

it('names the wait an attempt is in: its own unanswered request, or an earlier attempt\'s export (#1484)', () => {
  const unsettled = { attempt: 1, requestedAt: 0, answeredAt: 100, bookmark: 'b1' };
  const at = (id: number, bookmark: string | null = null, stage: 'export' | 'download' = 'export') => ({ id, stage, bookmark });
  expect([
    exportWait(at(1), unsettled, 200, PRODUCER_LIMITS),
    exportWait(at(2), unsettled, 200, PRODUCER_LIMITS),
    exportWait(at(2), unsettled, 100 + PRODUCER_LIMITS.exportStaleMs, PRODUCER_LIMITS),
    exportWait(at(2, 'b2'), unsettled, 200, PRODUCER_LIMITS),
    exportWait(at(2, null, 'download'), unsettled, 200, PRODUCER_LIMITS),
    exportWait(at(2), null, 200, PRODUCER_LIMITS),
  ]).toEqual(['own_request', 'earlier_export', null, null, null, null]);
});

it('ends an attempt whose own request was never answered as export_unanswered, never as a stalled export (#1484)', async () => {
  const state = checkpoint();
  let clock = 0;
  const limits = { ...PRODUCER_LIMITS, exportPollMs: 60_000, maxPollsPerStep: 1 };
  const { port } = ports({ exports: [{ status: 'error', bookmark: null, failure: failure('transport', null, true) }], now: () => clock });
  await continueAttempt(state, port, limits);
  expect(exportWait(state.state, state.unsettledExport(), clock, limits)).toBe('own_request');
  clock = limits.exportPollMs + 1;
  const over = await continueAttempt(state, port, limits);
  expect([over.stage, over.error]).toEqual(['failed', 'export_unanswered']);
});
