import { afterEach, describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { issueMemberToken } from './helpers/member-token.js';
import { SERVER_FEATURES } from '@myco-server-worker/constants.js';
import { HARNESS_HELD_ELSEWHERE_FEATURE, MAX_HARNESS_DEPLOYMENT_CHARS, HARNESS_RUN_CAPTURE_MARGIN_MS, HARNESS_SILENT_MS } from '@goondocks/myco-shared/harness-health';
import {
  MACHINE_ACTIVE_MS,
  parseProvisionedHarnessReport,
  recordProvisionedHarnessReport,
  provisionedHarnessHealth } from '@myco-server-worker/core/harness-health.js';
import type { Signal } from '@goondocks/myco-shared/signals';
import { readSignals } from '@myco-server-worker/core/signals/answer.js';
import { memberPost, sqliteEnv } from './helpers/fixtures.js';

let clock: { mockRestore(): void } | undefined;
afterEach(() => clock?.mockRestore());
const NOW = 4_000_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PATH = '/members/harnesses/report';

/** A use of the harness reported after every repair marker these tests write, so a trust hold asks for approval. */
const USED_AFTER_REPAIR = NOW + 24 * HOUR;
const fact = (id: string, state: 'ready' | 'binary_missing' | 'unwritable' | 'trust_required' | 'repair_failed', action?: string,
  ranAt = state === 'trust_required' ? USED_AFTER_REPAIR : undefined) =>
  ({ id, provisioned: true as const, activityScope: 'deployment' as const, state, ...(action === undefined ? {} : { action }), ...(ranAt === undefined ? {} : { ranAt }) });

async function rig(onSql?: (sql: string) => void) {
  const fixture = sqliteEnv(onSql === undefined ? {} : { onSql });
  fixture.sqlite.run(`INSERT INTO machine_claims (machine_id, member_id, claimed_at, label) VALUES ('machine_1', 'mem_machine_1', ?, 'Ada laptop'), ('machine_2', 'mem_machine_2', ?, 'Lin laptop')`, [NOW, NOW]);
  const token1 = (await issueMemberToken(fixture.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now())).token;
  const token2 = (await issueMemberToken(fixture.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, Date.now())).token;
  // Each machine refreshed its credential at NOW too, so it is in contact when attention is read then.
  for (const n of [1, 2]) await issueMemberToken(fixture.db, { memberId: `mem_machine_${n}`, machineId: `machine_${n}` }, NOW);
  const post = async (token: string, body: unknown) => {
    const res = await worker.fetch(memberPost(token, body, PATH), fixture.env);
    return { status: res.status, body: await res.json() as Record<string, unknown>, features: res.headers.get('x-myco-features') };
  };
  const attention = async (now = NOW) => (await readSignals(fixture.serverEnv, now)).items
    .filter((item): item is Signal<'harness_needs_repair' | 'harness_capture_silent'> => item.kind === 'harness_needs_repair' || item.kind === 'harness_capture_silent');
  const session = (machine: string, id: string, agent: string, at: number, channel: 'cli' | 'import' = 'cli', createdAt = at) => {
    fixture.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, last_live_received_at,last_trust_start_at)
      VALUES ('proj_1', ?, ?, 'mt_test', ?, ?, ?, ?,?)`, [id, machine, at, at, agent, channel === 'import' ? null : at,channel === 'import' ? null : Math.min(at,createdAt)]);
    fixture.sqlite.run(`INSERT INTO events (project_id, event_id, session_id, token_id, kind, channel, payload, envelope_hash, created_at, received_at)
      VALUES ('proj_1', ?, ?, 'mt_test', 'session.start', ?, '{}', 'test', ?, ?)`, [`event_${id}`, id, channel, createdAt, at]);
  };
  return { fixture, token1, token2, post, attention, session };
}

describe('provisioned harness health', () => {
  it('keeps trust required until that harness captures after the first report, even when its report repeats', async () => {
    const r = await rig();
    await recordProvisionedHarnessReport(r.fixture.db, 'machine_1', { harnesses: [fact('codex', 'trust_required', 'Approve Codex in system settings.')] }, NOW - 3 * HOUR);
    r.session('machine_1', 'earlier', 'codex', NOW - 4 * HOUR);
    expect((await r.attention()).map((item) => item.kind)).toEqual(['harness_needs_repair']);
    await recordProvisionedHarnessReport(r.fixture.db, 'machine_1', { harnesses: [fact('codex', 'trust_required', 'Approve Codex in system settings.')] }, NOW - HOUR);
    r.session('machine_1', 'later', 'codex', NOW - 2 * HOUR);
    expect(await r.attention()).toEqual([]);
    expect(await r.attention(NOW + 31 * 24 * HOUR)).toEqual([]);
  });

  it('a new repair marker prevents a start queued before that repair from confirming trust', async () => {
    const r = await rig();
    const pending = { ...fact('codex', 'trust_required', 'Restart Codex and trust hooks'), hookRepairAt: 1 };
    await recordProvisionedHarnessReport(r.fixture.db, 'machine_1', { harnesses: [pending] }, NOW - 4 * HOUR);
    await recordProvisionedHarnessReport(r.fixture.db, 'machine_1', { harnesses: [{ ...pending, hookRepairAt: 2 }] }, NOW - HOUR);
    r.session('machine_1', 'queued_old_start', 'codex', NOW, 'cli', NOW - 2 * HOUR);
    expect((await r.attention()).map((item) => item.kind)).toEqual(['harness_needs_repair']);
    r.session('machine_1', 'after_new_repair', 'codex', NOW - 1);
    expect(await r.attention()).toEqual([]);
  });

  it('flags an unusually quiet provisioned harness only while the same machine is active, and clears on capture', async () => {
    const r = await rig();
    await recordProvisionedHarnessReport(r.fixture.db, 'machine_1', { harnesses: [fact('codex', 'ready')] }, NOW - 3 * HARNESS_SILENT_MS);
    r.session('machine_1', 'old_codex', 'codex', NOW - HARNESS_SILENT_MS - 1);
    expect(await r.attention()).toEqual([]);
    r.session('machine_2', 'other_machine', 'claude-code', NOW - 1);
    expect(await r.attention()).toEqual([]);
    r.session('machine_1', 'imported_other_agent', 'claude-code', NOW - MACHINE_ACTIVE_MS + 2, 'import');
    expect(await r.attention()).toEqual([]);
    r.session('machine_1', 'other_agent', 'claude-code', NOW - MACHINE_ACTIVE_MS + 1);
    expect(await r.attention()).toEqual([]);
    const oldCapture = NOW - HARNESS_SILENT_MS - 1;
    await recordProvisionedHarnessReport(r.fixture.db, 'machine_1', { harnesses: [fact('codex', 'ready', undefined, oldCapture)] }, NOW - HOUR);
    expect(await r.attention()).toEqual([]);
    await recordProvisionedHarnessReport(r.fixture.db, 'machine_1', { harnesses: [fact('codex', 'ready', undefined, oldCapture + HARNESS_RUN_CAPTURE_MARGIN_MS)] }, NOW - HOUR);
    expect(await r.attention()).toEqual([]);
    await recordProvisionedHarnessReport(r.fixture.db, 'machine_1', { harnesses: [fact('codex', 'ready', undefined, oldCapture + HARNESS_RUN_CAPTURE_MARGIN_MS + 1)] }, NOW - HOUR);
    expect(await r.attention()).toEqual([expect.objectContaining({ kind: 'harness_capture_silent', harness: 'codex', machineId: 'machine_1', lastCapturedAt: NOW - HARNESS_SILENT_MS - 1 })]);
    r.session('machine_1', 'new_codex', 'codex', NOW - 1);
    expect(await r.attention()).toEqual([]);
  });
});

it('accepts held tools as informational wiring without repair attention while preserving capture-silence attention', async () => {
  const r = await rig();
  const held = { activityScope: 'deployment' as const, id: 'claude-code', provisioned: true as const, state: 'held_elsewhere' as const, toolsDeployment: 'https://other.myco.example', ranAt: NOW };
  expect(SERVER_FEATURES).toContain(HARNESS_HELD_ELSEWHERE_FEATURE);
  r.session('machine_1', 'old_claude', 'claude-code', NOW - 2 * HARNESS_SILENT_MS);
  const response = await r.post(r.token1, { harnesses: [held] });
  expect(response.body).toMatchObject({ persisted: true });
  expect(response.features?.split(',')).toContain(HARNESS_HELD_ELSEWHERE_FEATURE);
  expect(await r.attention()).toEqual([expect.objectContaining({ kind: 'harness_capture_silent', harness: 'claude-code' })]);
  expect((await r.attention()).some(item => item.kind === 'harness_needs_repair')).toBe(false);
  expect(await provisionedHarnessHealth(r.fixture.db, 'mem_machine_1', { all: true })).toEqual([{ ...held, machineId: 'machine_1', machineName: 'Ada laptop' }]);
  for (const toolsDeployment of ['', 'https://bad.example/\n', 'x'.repeat(MAX_HARNESS_DEPLOYMENT_CHARS + 1)]) {
    expect(parseProvisionedHarnessReport({ harnesses: [{ ...held, toolsDeployment }] })).toBeNull();
  }
  expect(parseProvisionedHarnessReport({ harnesses: [{ ...held, toolsDeployment: undefined }] })).toBeNull();
  expect(parseProvisionedHarnessReport({ harnesses: [{ ...held, state: 'ready' }] })).toBeNull();
  expect(parseProvisionedHarnessReport({ harnesses: [{ ...held, action: 'Provision it' }] })).toBeNull();
});

it('unscoped use of another harness cannot establish this Deployment machine activity', async () => {
  const r = await rig();
  r.session('machine_1', 'old_scoped', 'codex', NOW - 2 * HARNESS_SILENT_MS);
  const { activityScope: _scope, ...legacy } = fact('cursor', 'ready', undefined, NOW);
  await recordProvisionedHarnessReport(r.fixture.db, 'machine_1', { harnesses: [fact('codex', 'ready', undefined, NOW - 2 * HOUR), legacy] }, NOW);
  expect(await r.attention()).toEqual([]);
});

it('keeps a confirmed repair generation confirmed across later activity reports while other destinations wait', async () => {
  const r = await rig();
  const held = { ...fact('codex', 'trust_required', 'Approve capture.'), hookRepairAt: NOW - HOUR };
  await recordProvisionedHarnessReport(r.fixture.db, 'machine_1', { harnesses: [held] }, NOW - 100);
  r.session('machine_1', 'confirmed', 'codex', NOW - 50);
  expect(await r.attention()).toEqual([]);
  await recordProvisionedHarnessReport(r.fixture.db, 'machine_1', { harnesses: [{ ...held, ranAt: NOW }] }, NOW);
  expect(await r.attention()).toEqual([]);
  await recordProvisionedHarnessReport(r.fixture.db, 'machine_1', { harnesses: [{ ...held, hookRepairAt: NOW + 1 }] }, NOW + 1);
  expect(await r.attention(NOW + 1)).toEqual([expect.objectContaining({ kind: 'harness_needs_repair', state: 'trust_required', since: NOW + 1 })]);
});

