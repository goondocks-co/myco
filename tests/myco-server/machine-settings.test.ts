/**
 * A machine's settings on the Deployment (#1393): who reaches them, what a value may be, the default that resets a
 * leaf, and the block a machine is answered with.
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { machineAccess, machineBlockFor, readClaimedMachineSettings, resetMachineLeaf, setMachineLeaf } from '@myco-server-worker/core/machine-settings.js';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { withDocumentStores } from './helpers/document-stores.js';
import { changingAtStatement, failingStatement } from './helpers/store-faults.js';
import worker from '@myco-server-worker/index.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { sqliteEnv, memberPost, count } from './helpers/fixtures.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';
import { issueMemberToken } from './helpers/member-token.js';
import { enterProjects } from './helpers/projects.js';
import { sessionStartEvent } from '@myco/member/envelope.js';
import { tempStager } from '../member/helpers/server.js';
import { MACHINE_SETTINGS_FEATURE, MACHINE_SETTINGS_HEADER, MACHINE_UPDATE_HEADER } from '@goondocks/myco-shared/member-protocol';

const NOW = 1_800_000_000_000;
const claimed = (memberId: string, machineId: string) => ({ memberId, machineId, admitted: { kind: 'unrestricted' as const }, now: NOW });
const blockFor = (db: ServerEnv['db'], memberId: string, machineId: string) => machineBlockFor(db, claimed(memberId, machineId));
/** The auto-join leaves a machine holds (#1547), at their defaults. */
const AT_DEFAULT = { 'capture.prompt_file_roots': [], 'capture.auto_join_roots': [], 'capture.connect_roots': {}, 'capture.quiet_roots': [], 'capture.dismissed_roots': {}, 'capture.quiet_folders': {} };
const DEFAULT_ROWS = [
  { leaf: 'capture.prompt_file_roots', configured: false, value: [], updatedAt: null, updatedBy: null },
  { leaf: 'capture.auto_join_roots', configured: false, value: [], updatedAt: null, updatedBy: null },
  { leaf: 'capture.connect_roots', configured: false, value: {}, updatedAt: null, updatedBy: null },
  { leaf: 'capture.quiet_roots', configured: false, value: [], updatedAt: null, updatedBy: null },
  { leaf: 'capture.dismissed_roots', configured: false, value: {}, updatedAt: null, updatedBy: null },
  { leaf: 'capture.quiet_folders', configured: false, value: {}, updatedAt: null, updatedBy: null },
];

function rig() {
  const e = sqliteEnv();
  for (const [id, role, github] of [['mem_admin', 'admin', '9100'], ['mem_a', 'member', '9101'], ['mem_b', 'member', '9102']] as const) {
    e.sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at, role) VALUES (?, ?, ?, ?)`, [id, id, NOW, role]);
    e.sqlite.run(`UPDATE members SET github_id = ? WHERE id = ?`, [github, id]);
  }
  e.sqlite.run(`INSERT INTO machine_claims (machine_id, member_id, claimed_at, folders_asked) VALUES ('m_a', 'mem_a', ?, 1), ('m_b', 'mem_b', ?, 1)`, [NOW, NOW]);
  return e;
}

const CONNECTS = 'capture.connect_roots';

describe('a stale repair of a machine\'s connections', () => {
  const seeded = async (db: ServerEnv['db']) => {
    await db.prepare("INSERT INTO members (id, label, created_at, role) VALUES ('mem_repair', 'r', 1, 'member')").run();
    await db.prepare("INSERT INTO machine_claims (machine_id, member_id, claimed_at) VALUES ('m_repair', 'mem_repair', 1)").run();
    await db.prepare("INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES ('m_repair', ?, '{bad', 1, 'mem_repair')").bind(CONNECTS).run();
  };

  it('answers a conflict when another write changed the document, and absent only when the claim is gone, on both stores', async () => {
    await withDocumentStores(async db => {
      await seeded(db);
      const changed = changingAtStatement(db, 'machineSettings.bumpOnRepair', () => db.prepare("UPDATE machine_settings SET value='{worse' WHERE machine_id='m_repair' AND leaf=?").bind(CONNECTS).run());
      expect(await resetMachineLeaf(changed.store, 'm_repair', CONNECTS, 'mem_repair', NOW)).toEqual({ applied: false, reason: 'conflict', detail: expect.stringContaining('GET /api/machines/m_repair/settings') });
      expect(changed.landed()).toBe(true);
      expect(await db.prepare('SELECT value FROM machine_settings WHERE machine_id=\'m_repair\' AND leaf=?').bind(CONNECTS).first()).toEqual({ value: '{worse' });

      const revoked = changingAtStatement(db, 'machineSettings.bumpOnRepair', () => db.prepare("UPDATE members SET revoked_at=1 WHERE id='mem_repair'").run());
      expect(await resetMachineLeaf(revoked.store, 'm_repair', CONNECTS, 'mem_repair', NOW)).toEqual({ applied: false, reason: 'absent' });
      expect(revoked.landed()).toBe(true);
    });
  });

  it('reaches the member who owns the machine as a 409 that names the next read', async () => {
    const e = sqliteEnv();
    try {
      e.sqlite.run("INSERT OR IGNORE INTO members (id, label, created_at, role) VALUES ('mem_a', 'mem_a', ?, 'member')", [NOW]);
      e.sqlite.run("UPDATE members SET github_id = '9101' WHERE id = 'mem_a'");
      e.sqlite.run("INSERT INTO machine_claims (machine_id, member_id, claimed_at) VALUES ('m_a', 'mem_a', ?)", [NOW]);
      e.sqlite.run("INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES ('m_a', ?, '{bad', 1, 'mem_a')", [CONNECTS]);
      const raced = changingAtStatement(e.db, 'machineSettings.bumpOnRepair', () => {
        e.sqlite.run("UPDATE machine_settings SET value='{worse' WHERE machine_id='m_a' AND leaf=?", [CONNECTS]);
      });
      e.env.MYCO_DB = raced.store;
      const response = await worker.fetch(new Request(`https://s/api/machines/m_a/settings/${CONNECTS}`, {
        method: 'PUT',
        headers: { cookie: await ownerCookie(e.db, Date.now(), '9101'), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' },
        body: JSON.stringify({ value: null, reset: true }),
      }), { ...e.env, ...OWNER_ENV });
      expect(raced.landed()).toBe(true);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ applied: false, reason: 'conflict', detail: expect.stringContaining('nothing was saved') });
      expect(e.sqlite.query('SELECT value FROM machine_settings WHERE machine_id=\'m_a\' AND leaf=?').get(CONNECTS)).toEqual({ value: '{worse' });
    } finally { e.sqlite.close(); }
  });
});

describe('a machine\'s settings', () => {
  it('are reached by the member the machine belongs to, and by no other member, an admin included', async () => {
    const e = rig();
    expect(await machineAccess(e.db, 'mem_a', 'm_a')).toBe('allowed');
    expect(await machineAccess(e.db, 'mem_admin', 'm_a')).toBe('forbidden');
    expect(await machineAccess(e.db, 'mem_b', 'm_a')).toBe('forbidden');
    expect(await machineAccess(e.db, 'mem_admin', 'm_nobody')).toBe('absent');
    // The write itself is conditioned on the claim: a member who does not claim the machine neither sets nor resets it.
    await setMachineLeaf(e.db, 'm_a', 'capture.plan_dirs', ['docs/plans'], 'mem_a', NOW);
    expect(await setMachineLeaf(e.db, 'm_a', 'capture.plan_dirs', ['elsewhere'], 'mem_admin', NOW + 1)).toEqual({ applied: false, reason: 'absent' });
    await setMachineLeaf(e.db, 'm_a', 'capture.plan_dirs', [], 'mem_admin', NOW + 2);
    expect(await blockFor(e.db, 'mem_a', 'm_a')).toEqual({ leaves: { ...AT_DEFAULT, 'capture.plan_dirs': ['docs/plans'] } });
  });

  it('refuse a folder that is, or resolves to, the filesystem root, the home or the project root, and any that climbs out', async () => {
    const e = rig();
    const broad = ['/', '//', '/./', '~', '~/', '~/.', '~//', '.', './', './/.', '..', '../plans', 'docs/../../plans', '~/../plans', '/fixture/../etc', '~root/plans'];
    const refused = await Promise.all(broad.map(async (entry) => [entry, (await setMachineLeaf(e.db, 'm_a', 'capture.plan_dirs', [entry], 'mem_a', NOW)).applied] as const));
    expect(Object.fromEntries(refused)).toEqual(Object.fromEntries(broad.map((entry) => [entry, false])));
    expect(await setMachineLeaf(e.db, 'm_a', 'capture.plan_dirs', ['./docs/plans', '~/notes/plans', '/srv/plans', 'a..b/plans'], 'mem_a', NOW)).toEqual({ applied: true });
  });

  it('saves only explicitly scoped prompt roots and answers the machine with the approved list', async () => {
    const e = rig();
    const leaf = 'capture.prompt_file_roots';
    for (const root of ['~', '/', '/Users/example', '/Users', '~/../tasks']) {
      expect(await setMachineLeaf(e.db, 'm_a', leaf, [root], 'mem_a', NOW)).toMatchObject({ applied: false, reason: 'invalid_value' });
    }
    expect(await setMachineLeaf(e.db, 'm_a', leaf, ['~/tasks'], 'mem_a', NOW)).toEqual({ applied: true });
    expect((await blockFor(e.db, 'mem_a', 'm_a'))?.leaves[leaf]).toEqual(['~/tasks']);
    e.sqlite.close();
  });

  it('hold capture folders to the one capture folder rule: a drive root and a relative folder refused, a Windows home folder kept', async () => {
    const e = rig();
    for (const entry of ['C:\\', 'C:/', 'C:\\\\', '/', '~', 'Repos']) {
      expect({ entry, write: await setMachineLeaf(e.db, 'm_a', 'capture.auto_join_roots', [entry], 'mem_a', NOW) }).toMatchObject({ entry, write: { applied: false, reason: 'invalid_value' } });
    }
    expect(await setMachineLeaf(e.db, 'm_a', 'capture.auto_join_roots', ['~\\Repos', 'D:\\work', '/srv/repos'], 'mem_a', NOW)).toEqual({ applied: true });
    // A plan folder keeps its own rule: relative to each project is allowed there.
    expect(await setMachineLeaf(e.db, 'm_a', 'capture.plan_dirs', ['docs/plans'], 'mem_a', NOW)).toEqual({ applied: true });
  });

  it('answer another member\'s machine word for word as a missing one, read and write alike, and write the path\'s machine whatever the body names', async () => {
    const e = rig();
    const env = { ...e.env, ...OWNER_ENV };
    const as = async (sub: string, method: string, path: string, body?: unknown) => worker.fetch(new Request(`https://s${path}`, {
      method, headers: { cookie: await ownerCookie(e.db, Date.now(), sub), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
    const told = async (...request: Parameters<typeof as>) => { const answer = await as(...request); return { status: answer.status, headers: [...answer.headers], body: await answer.text() }; };
    for (const sub of ['9100', '9102']) for (const [method, leaf, body] of [['GET', '', undefined], ['PUT', '/capture.plan_dirs', { value: ['plans'] }], ['PUT', '/capture.plan_dirs', {}], ['PUT', '/no.such.leaf', { value: 1 }]] as const) {
      const theirs = await told(sub, method, `/api/machines/m_a/settings${leaf}`, body);
      expect(theirs).toMatchObject({ status: 404, body: '{"error":"not_found"}' });
      expect(theirs).toEqual(await told(sub, method, `/api/machines/m_gone/settings${leaf}`, body));
    }
    expect((await as('9101', 'PUT', '/api/machines/m_a/settings/capture.plan_dirs', { value: ['plans'], machineId: 'm_b' })).status).toBe(200);
    expect({ a: await blockFor(e.db, 'mem_a', 'm_a'), b: await blockFor(e.db, 'mem_b', 'm_b') })
      .toEqual({ a: { leaves: { ...AT_DEFAULT, 'capture.plan_dirs': ['plans'] } }, b: { leaves: { ...AT_DEFAULT, 'capture.plan_dirs': [] } } });
    expect(e.sqlite.query(`SELECT machine_id FROM machine_settings`).all()).toEqual([{ machine_id: 'm_a' }]);
    expect((await as('9101', 'GET', '/api/machines/m_a/settings')).status).toBe(200);
  });

  it('take a list of paths, refuse anything else, and return to the default by being set to it', async () => {
    const e = rig();
    for (const bad of ['plans', [''], ['a', 'a'], ['bad\npath'], Array.from({ length: 17 }, (_, i) => `p${i}`), ['x'.repeat(257)]]) {
      expect(await setMachineLeaf(e.db, 'm_a', 'capture.plan_dirs', bad, 'mem_a', NOW)).toMatchObject({ applied: false, reason: 'invalid_value' });
    }
    expect(await setMachineLeaf(e.db, 'm_a', 'update.unknown', 'beta', 'mem_a', NOW)).toEqual({ applied: false, reason: 'unknown_leaf' });
    expect(await setMachineLeaf(e.db, 'm_nobody', 'capture.plan_dirs', ['plans'], 'mem_a', NOW)).toEqual({ applied: false, reason: 'absent' });
    expect(await setMachineLeaf(e.db, 'm_a', 'capture.plan_dirs', ['docs/plans', '~/notes', '/abs/plans'], 'mem_a', NOW)).toEqual({ applied: true });
    expect(await readClaimedMachineSettings(e.db, claimed('mem_a', 'm_a'))).toEqual(expect.arrayContaining([expect.objectContaining({ leaf: 'capture.plan_dirs', configured: true, value: ['docs/plans', '~/notes', '/abs/plans'], updatedAt: NOW, updatedBy: 'mem_a' }), ...DEFAULT_ROWS.map(row => expect.objectContaining(row))]));
    expect(await setMachineLeaf(e.db, 'm_a', 'capture.plan_dirs', [], 'mem_a', NOW + 1)).toEqual({ applied: true });
    expect(e.sqlite.query(`SELECT COUNT(*) AS n FROM machine_settings`).get()).toEqual({ n: 0 });
    expect(await readClaimedMachineSettings(e.db, claimed('mem_a', 'm_a'))).toEqual(expect.arrayContaining([expect.objectContaining({ leaf: 'capture.plan_dirs', configured: false, value: [], updatedAt: null, updatedBy: null }), ...DEFAULT_ROWS.map(row => expect.objectContaining(row))]));
  });

  it('capture nothing by themselves until the machine says which folders, refuse its folders by the dashboard\'s rule, and keep "none" as its answer', async () => {
    const e = rig();
    const { token } = await issueMemberToken(e.db, { memberId: 'mem_a', machineId: 'm_a' }, Date.now());
    const answer = async (body: unknown) => (await worker.fetch(memberPost(token, body, '/members/capture-folders'), e.env)).json();
    const held = async () => {
      const block = (await (await worker.fetch(memberPost(token, {}, '/members/settings', { [MACHINE_SETTINGS_HEADER]: MACHINE_SETTINGS_FEATURE }), e.env)).json() as { machine: { leaves: Record<string, unknown>; unanswered?: string[] } }).machine;
      return { folders: block.leaves['capture.auto_join_roots'], unanswered: block.unanswered };
    };
    expect(await held()).toEqual({ folders: [], unanswered: ['capture.auto_join_roots'] });
    for (const body of [{ folders: ['~'] }, { folders: '~/code' }, { folders: ['~/code'], machineId: 'm_b' }]) expect(await answer(body)).toMatchObject({ persisted: false, code: 'invalid_request' });
    for (const folders of [[], ['~/code']]) {
      expect(await answer({ folders })).toEqual({ persisted: true });
      expect(await held()).toEqual({ folders, unanswered: undefined });
    }
    // Cleared from the dashboard, the answer is "none": the person is not asked again.
    expect(await resetMachineLeaf(e.db, 'm_a', 'capture.auto_join_roots', 'mem_a', NOW)).toEqual({ applied: true });
    expect(await held()).toEqual({ folders: [], unanswered: undefined });
    // A credential that works in one Project changes nothing for the whole machine.
    e.sqlite.run("UPDATE member_credentials SET rotates=0,purpose='sandbox',bound_project_id='proj_1',source_enrollment_id='e' WHERE member_id='mem_a'");
    expect(await answer({ folders: ['~/code'] })).toMatchObject({ persisted: false, code: 'not_admin' });
    expect(await held()).toMatchObject({ folders: [] });
    expect(await blockFor(e.db, 'mem_b', 'm_b')).toEqual({ leaves: { ...AT_DEFAULT, 'capture.plan_dirs': [] } });
  });

  it('are answered to the member that claims the machine, and to nobody asking from a machine it does not claim', async () => {
    const e = rig();
    await setMachineLeaf(e.db, 'm_a', 'capture.plan_dirs', ['docs/plans'], 'mem_a', NOW);
    expect(await blockFor(e.db, 'mem_a', 'm_a')).toEqual({ leaves: { ...AT_DEFAULT, 'capture.plan_dirs': ['docs/plans'] } });
    expect(await blockFor(e.db, 'mem_b', 'm_a')).toBeNull();
    expect(await blockFor(e.db, 'mem_b', 'm_b')).toEqual({ leaves: { ...AT_DEFAULT, 'capture.plan_dirs': [] } });
    // A run's credential names the harness member, which claims no machine.
    expect(await blockFor(e.db, 'mem_harness', 'harness-runtime')).toBeNull();
  });
});

it.each(['fails', 'follows the expiry of its credential by the store\'s clock alone'])('keeps a stored delivery successful when its settings exchange %s, and records nothing of it', async (cause) => {
  const e = rig(), now = Date.now();
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await enterProjects(e.db, 'mem_a', 'proj_1');
    const { token } = await issueMemberToken(e.db, { memberId: 'mem_a', machineId: 'm_a' }, now);
    const failed = failingStatement(e.db, 'machineSettings.presented', { times: cause === 'fails' ? 1 : 0 });
    if (cause !== 'fails') e.sqlite.run(`CREATE TRIGGER expire AFTER INSERT ON events BEGIN UPDATE member_credentials SET expires_at=${now + 1}; END`);
    const claims = () => e.sqlite.query('SELECT * FROM machine_claims').all(), held = claims();
    const event = sessionStartEvent({ agent: 'windsurf', sessionId: crypto.randomUUID(), stage: tempStager().stage }, { startedAt: now });
    const response = await createServer({ now: () => now, sourceOf: () => '1.2.3.4', fetchImpl: fetch }).handleRequest(memberPost(token, event.envelope, '/events', {
      [MACHINE_SETTINGS_HEADER]: MACHINE_SETTINGS_FEATURE, [MACHINE_UPDATE_HEADER]: JSON.stringify({ order: 1, requests: {}, values: { 'update.automatic': true } }),
    }), { ...e.serverEnv, db: failed.store } as never);
    const { persisted, machine } = await response.json() as Record<string, unknown>;
    expect([response.status, persisted, machine, response.headers.get(MACHINE_UPDATE_HEADER)]).toEqual([200, true, undefined, null]);
    expect([count(e.sqlite, 'events'), claims()]).toEqual([1, held]);
    expect(log.mock.calls.filter(([line]) => JSON.parse(String(line)).kind === 'machine_settings_exchange_failed')).toHaveLength(1);
  } finally { log.mockRestore(); e.sqlite.close(); }
});
