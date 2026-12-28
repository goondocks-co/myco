/**
 * The owner surface: what admission captures before an export runs, what it refuses, what it wakes, and what a
 * status answer may claim. The producer itself is a stand-in here; its own behaviour is proven in its own suites.
 */
import { registerBlob } from './helpers/d1.js';
import { releaseNow } from './helpers/release-now.js';
import { expect, it } from 'bun:test';
import { handleForgetUnsettledExport, handleRecoveryExportStatus, handleStartRecoveryExport } from '@myco-server-worker/api/recovery.js';
import { settlementOf, type AttemptStage, type RecoveryAdmission, type RecoveryAdmissionReadiness, type RecoveryProducerStatus, type ForgetUnsettledOutcome } from '@myco-server-worker/core/recovery-producer.js';
import { drainObjectReleases } from '@myco-server-worker/core/object-release.js';
import { recoveryHoldRelease } from '@myco-server-worker/core/recovery-hold.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { askedBy } from './helpers/owner.js';

const AT = { now: 1_000 };

const idle: RecoveryProducerStatus = {
  attempt: null, stage: 'idle', form: 'staging', startedAt: null, recoverable: false, staged: null, export: null, error: null, transientSpent: 0, stagedSchema: null,
};

function producer() {
  const seen: RecoveryAdmission[] = [];
  let status: RecoveryProducerStatus = idle;
  const carried = new Map<string, { id: number; stage: AttemptStage }>();
  const retired = new Set<string>();
  return {
    seen, carried, retired,
    set: (next: Partial<RecoveryProducerStatus>) => { status = { ...idle, ...next }; },
    port: {
      admission: { ready: true } as RecoveryAdmissionReadiness,
      admit: async (admission: RecoveryAdmission) => {
        if (retired.has(admission.holdToken)) return { ...status, holdRetired: true as const };
        seen.push(admission);
        status = { ...idle, attempt: seen.length, stage: 'export' as const };
        carried.set(admission.holdToken, { id: seen.length, stage: 'export' });
        return status;
      },
      settleHold: async (token: string) => {
        const settlement = settlementOf(carried.get(token) ?? null);
        if (settlement.state === 'retired') retired.add(token);
        return settlement;
      },
      status: async () => status,
      pendingStagingPrunes: async () => 0,
      pruneStagings: async () => ({ releasedFiles: 0, releasedStagings: 0, refused: null, pending: 0 }),
      noteSchemaDrift: async () => { throw new Error('a status read must not mutate an attempt'); },
    },
  };
}

it('captures the schema before any export, names its tables, and admits it', async () => {
  const env = sqliteEnv();
  const held = producer();
  const response = await askedBy(handleStartRecoveryExport, { ...env.serverEnv, recovery: held.port, wake: async () => {} }, AT);
  expect(response.status).toBe(200);
  const body = await response.json() as Record<string, unknown>;
  expect([body.stage, body.recoverable]).toEqual(['export', false]);

  const [admission] = held.seen;
  expect(admission!.tables).toContain('sessions');
  expect(admission!.tables).toContain('sqlite_sequence');
  const captured = JSON.parse(admission!.schema) as Array<{ name: string; type: string; storage: string | null }>;
  expect(captured.some((row) => row.name === 'sessions' && row.type === 'table')).toBe(true);
  expect(captured.some((row) => row.name === 'search_documents_fts')).toBe(true);
  // The definitions the export is later held to travel with the admission, taken from the same capture: one
  // definition per ordinary table, and none for an index, a view or a virtual table.
  const definitions = admission!.captured;
  expect(Object.keys(definitions).sort()).toEqual(captured.filter((row) => row.storage === 'table').map((row) => row.name).sort());
  expect(definitions.sessions).toContain('CREATE TABLE');
  env.sqlite.close();
});

it('refuses a schema this recovery cannot reconstruct, before an export pauses anything', async () => {
  const env = sqliteEnv();
  env.sqlite.exec("CREATE VIRTUAL TABLE opaque_fts USING fts5(body)");
  const held = producer();
  const response = await askedBy(handleStartRecoveryExport, { ...env.serverEnv, recovery: held.port }, AT);
  expect([response.status, await response.json()]).toMatchObject([400, { reason: expect.stringContaining('cannot reconstruct virtual table opaque_fts') }]);
  expect(held.seen).toEqual([]);
  env.sqlite.close();
});

const holds = (env: ReturnType<typeof sqliteEnv>) => env.sqlite.query('SELECT token, released_at, release_reason FROM recovery_holds ORDER BY acquired_at, token').all() as Array<{ token: string; released_at: number | null; release_reason: string | null }>;

it('releases a hold only on an authoritative answer: kept while its attempt advances or the producer cannot answer, released once it rests', async () => {
  const env = sqliteEnv();
  const held = producer();
  await askedBy(handleStartRecoveryExport, { ...env.serverEnv, recovery: held.port }, AT);
  const token = holds(env)[0]!.token;
  const serverEnv = (recovery: unknown) => ({ ...env.serverEnv, recovery }) as never;

  expect(await recoveryHoldRelease(serverEnv(held.port), 2_000)).toBe(0);
  expect(await recoveryHoldRelease(serverEnv({ ...held.port, settleHold: async () => { throw new Error('unreachable'); } }), 3_000)).toMatchObject({ changed: 0, failure: { code: 'recovery_hold_unverified' } });
  expect(await recoveryHoldRelease(serverEnv(undefined), 4_000)).toMatchObject({ changed: 0, failure: { code: 'recovery_hold_unverified' } });
  expect(holds(env)).toEqual([{ token, released_at: null, release_reason: null }]);

  held.carried.set(token, { id: 1, stage: 'complete' });
  expect(await recoveryHoldRelease(serverEnv(held.port), 5_000)).toBe(1);
  expect(holds(env)).toEqual([{ token, released_at: 5_000, release_reason: 'attempt 1 complete' }]);
  expect(await recoveryHoldRelease(serverEnv(held.port), 6_000)).toBe(0);
  env.sqlite.close();
});

it('retires a hold whose admission never landed, and refuses that token if the admission arrives after', async () => {
  const env = sqliteEnv();
  const held = producer();
  const lost = { ...held.port, admit: async () => { throw new Error('the admission answer was lost'); } };
  const unanswered = await askedBy(handleStartRecoveryExport, { ...env.serverEnv, recovery: lost }, AT);
  expect([unanswered.status, ((await unanswered.json()) as { error: string }).error]).toEqual([503, 'recovery_admission_unanswered']);
  const token = holds(env)[0]!.token;
  expect(await recoveryHoldRelease({ ...env.serverEnv, recovery: held.port } as never, 2_000)).toBe(1);
  expect(holds(env)).toEqual([{ token, released_at: 2_000, release_reason: 'retired' }]);
  const late = await held.port.admit({ holdToken: token } as RecoveryAdmission);
  expect(late.holdRetired).toBe(true);
  expect(held.seen).toEqual([]);
  env.sqlite.close();
});

it('keeps every release a deletion decides while the hold is open, and releases them once the hold settles', async () => {
  const env = sqliteEnv();
  const held = producer();
  const key = 'a'.repeat(64);
  registerBlob(env.sqlite, { projectId: 'proj_1', key, size: 1 });
  await askedBy(handleStartRecoveryExport, { ...env.serverEnv, recovery: held.port }, AT);
  expect(await releaseNow(env.db, [{ projectId: 'proj_1', key }], 2_000)).toEqual({ released: 0, deferred: 1 });
  await drainObjectReleases(env.serverEnv, 3_000);
  expect(env.sqlite.query('SELECT COUNT(*) AS n FROM blobs').get()).toEqual({ n: 1 });
  held.carried.set(holds(env)[0]!.token, { id: 1, stage: 'downloaded' });
  await recoveryHoldRelease({ ...env.serverEnv, recovery: held.port } as never, 4_000);
  await drainObjectReleases(env.serverEnv, 5_000);
  expect(env.sqlite.query('SELECT COUNT(*) AS n FROM blobs').get()).toEqual({ n: 0 });
  env.sqlite.close();
});

it('opens no hold and admits nothing when the producer cannot record the configuration', async () => {
  const env = sqliteEnv();
  const held = producer();
  const unready = { ...held.port, admission: { ready: false, reason: 'this Deployment carries no recovery configuration' } as RecoveryAdmissionReadiness };
  const refused = await askedBy(handleStartRecoveryExport, { ...env.serverEnv, recovery: unready }, AT);
  expect([refused.status, await refused.json()]).toEqual([503, { error: 'recovery_configuration_unavailable', message: 'this Deployment carries no recovery configuration' }]);
  expect([holds(env), held.seen]).toEqual([[], []]);
  // A status read still answers.
  expect((await askedBy(handleRecoveryExportStatus, { ...env.serverEnv, recovery: unready }, AT)).status).toBe(200);
  env.sqlite.close();
});

it('still answers an attempt already running and still settles its hold when the configuration is unavailable', async () => {
  const env = sqliteEnv();
  const held = producer();
  await askedBy(handleStartRecoveryExport, { ...env.serverEnv, recovery: held.port }, AT);
  const token = holds(env)[0]!.token;
  const unready = { ...held.port, admission: { ready: false, reason: 'stale configuration' } as RecoveryAdmissionReadiness };
  // While the attempt advances, an admission answers its progress and opens no second hold.
  const running = await askedBy(handleStartRecoveryExport, { ...env.serverEnv, recovery: unready }, AT);
  expect([running.status, ((await running.json()) as { stage: string }).stage]).toEqual([200, 'export']);
  expect([holds(env).length, held.seen.length]).toEqual([1, 1]);
  // Once it rests, the admission settles and releases that hold, then refuses without opening another.
  held.carried.set(token, { id: 1, stage: 'complete' });
  const after = await askedBy(handleStartRecoveryExport, { ...env.serverEnv, recovery: unready }, { now: 7_000 });
  expect(after.status).toBe(503);
  expect(holds(env)).toEqual([{ token, released_at: 7_000, release_reason: 'attempt 1 complete' }]);
  expect(await recoveryHoldRelease({ ...env.serverEnv, recovery: unready } as never, 8_000)).toBe(0);
  env.sqlite.close();
});

/**
 * The operator-backup hold an owner is told about comes from this Deployment's own database, while the attempt's
 * progress comes from the producer. A running export pauses that database, so the hold read must never decide the
 * answer: the producer's answer stands, and the hold is reported as unknown instead of as absent.
 */
const pausedDatabase = () => { throw new Error('D1_ERROR: Network connection lost (7500)'); };
/** A Deployment whose database refuses the hold read an answer reports, as it does while an export pauses it. */
const paused = (env: ReturnType<typeof sqliteEnv>) => ({
  ...env.serverEnv,
  db: {
    ...env.db,
    prepare: (sql: string) => (/SELECT token, acquired_at FROM recovery_holds WHERE released_at IS NULL AND holder = 'operator'/.test(sql)
      ? { bind: () => ({ first: pausedDatabase, all: pausedDatabase, run: pausedDatabase }), first: pausedDatabase, all: pausedDatabase, run: pausedDatabase }
      : env.db.prepare(sql)),
  },
});

it('keeps an admission it made when its database cannot say whether a backup holds it, after the wake', async () => {
  const env = sqliteEnv();
  const held = producer();
  // The hold this admission opens is written before the export starts; the read that follows the wake is the paused one.
  const opened = await askedBy(handleStartRecoveryExport, { ...env.serverEnv, recovery: held.port, wake: async () => {} }, AT);
  expect(opened.status).toBe(200);
  const answer = await askedBy(handleStartRecoveryExport, { ...paused(env), recovery: held.port, wake: async () => {} }, AT);
  // An admission already running is answered from the producer, and the hold read cannot take that answer away.
  expect(answer.status).toBe(200);
  const body = await answer.json() as Record<string, any>;
  expect([body.attempt, body.stage]).toEqual([1, 'export']);
  expect(body.operatorHold.open).toBe('unknown');
});

it('forgets an unsettled export through the producer at the owner\'s word, and says so when an attempt still runs (#1493 G3)', async () => {
  const env = sqliteEnv();
  const answers: ForgetUnsettledOutcome[] = [
    { refused: 'attempt_advancing', attempt: 4 }, { refused: 'export_recent', attempt: 3, forgettableAt: 1_200_900 },
    { forgotten: { attempt: 3, requestedAt: 900 } }, { forgotten: null },
  ];
  let asked = 0;
  const held = producer();
  const port = { ...held.port, forgetUnsettledExport: async () => answers[asked++]! };
  const forget = () => askedBy(handleForgetUnsettledExport, { ...env.serverEnv, recovery: port }, AT);

  const running = await forget();
  expect([running.status, await running.json()]).toMatchObject([409, { error: 'recovery_attempt_running' }]);
  // An export reported running inside the stale window is never forgotten, and the answer says from when it may be.
  const recent = await forget();
  expect([recent.status, await recent.json()]).toMatchObject([409, { error: 'recovery_export_recent', forgettableAt: 1_200_900, message: expect.stringContaining(new Date(1_200_900).toISOString()) }]);
  const forgotten = await forget();
  expect([forgotten.status, await forgotten.json() as unknown]).toEqual([200, { forgotten: { attempt: 3, requestedAt: 900 } }]);
  expect(await (await forget()).json() as unknown).toEqual({ forgotten: null });
  expect(asked).toBe(4);

  // A producer with no record of exports, or no producer, forgets nothing.
  expect((await askedBy(handleForgetUnsettledExport, { ...env.serverEnv, recovery: held.port }, AT)).status).toBe(400);
  expect((await askedBy(handleForgetUnsettledExport, { ...env.serverEnv, recovery: undefined }, AT)).status).toBe(400);
  env.sqlite.close();
});
