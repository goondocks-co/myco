/**
 * What a person decides of a signal that needs them (`/api/signals/decisions`): a yes starts Myco's repair and the signal
 * follows it, a no leaves it until it gets worse or turns its work off, and a no can be taken back.
 */
import { afterEach, expect, it } from 'bun:test';
import type { DecisionsAnswer, Signal, SignalFacts, SignalKind, SignalsAnswer } from '@goondocks/myco-shared/signals';
import type { SignalDeclaration } from '@myco-server-worker/core/signals/contract.js';
import { SIGNALS } from '@myco-server-worker/core/signals/registry.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import worker from '@myco-server-worker/index.js';
import { callTool } from '@myco-server-worker/mcp/server.js';
import { sqliteEnv, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { asCaller } from './helpers/capture.js';
import { storedConnection, UNSIGNED_APP } from './helpers/github-app.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';
import { enterProjects } from './helpers/projects.js';
import { changingAtStatement, failingStatement } from './helpers/store-faults.js';
import { issueMemberToken } from './helpers/member-token.js';
import { recordProvisionedHarnessReport } from '@myco-server-worker/core/harness-health.js';

const HOUR = 3_600_000, ADMIN = '9002', MEMBER = '9003', SEED = 'vault-seed', OF = '?project=proj_1';
const open: Array<ReturnType<typeof sqliteEnv>> = [];
afterEach(() => { for (const f of open.splice(0)) f.sqlite.close(); });

/** A server where seeding failed twice in `proj_1`, which only a person starts again. */
function deployment() {
  const f = sqliteEnv({ workerLogin: true });
  open.push(f);
  for (const [id, role, account] of [['mem_machine_2', 'admin', ADMIN], ['mem_machine_3', 'member', MEMBER]]) f.sqlite.run('UPDATE members SET role=?,github_id=? WHERE id=?', [role!, account!, id!]);
  turnOnGatedCapabilities(f.sqlite);
  f.sqlite.run(...storedConnection('proj_1'));
  f.sqlite.run("INSERT OR IGNORE INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','a','built-in',1,1)");
  const fails = (id: string, at: number) => f.sqlite.run("INSERT INTO agent_runs(project_id,id,agent_id,task,status,started_at,completed_at,error) VALUES('proj_1',?,'myco-agent',?,'failed',?,?,'it stopped')", [id, SEED, at, at + 1]);
  const ask = async (path: string, body?: object, sub = ADMIN) => {
    const answer = await worker.fetch(new Request(`https://s${path}`, { method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body),
      headers: { cookie: await ownerCookie(f.db, Date.now(), sub), origin: 'https://s', 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' } }),
    { ...f.env, ...OWNER_ENV, ...UNSIGNED_APP, HARNESS_LAUNCH_MODE: 'record' } as never);
    return { status: answer.status, body: await answer.json() as any };
  };
  const signal = async () => ((await ask('/api/signals')).body as SignalsAnswer).items.find((item) => item.kind === 'outcome_failed') as Signal<'outcome_failed'> | undefined;
  const decide = async (choice: string, { project = '?project=proj_1', sub = ADMIN, shown = undefined as Signal | undefined } = {}) => {
    const { key = '["proj_1","vault-seed"]', seen = '' } = shown ?? await signal() ?? {};
    return ask(`/api/signals/decisions${project}`, { kind: 'outcome_failed', key, seen, choice }, sub);
  };
  const decided = async () => ((await ask('/api/signals/decisions')).body as DecisionsAnswer).decisions;
  fails('run_1', Date.now() - 2 * HOUR);
  fails('run_2', Date.now() - HOUR);
  return { ...f, fails, ask, signal, decide, decided };
}

it('starts the repair a person approves once, follows it, and asks again when it failed', async () => {
  const { sqlite, signal, decide, decided } = deployment();
  expect(await signal()).toMatchObject({ standing: 'needs_person', choices: ['approve', 'leave', 'turn_off'], turnsOff: 'vault_evolution' });
  // The project it is of has to be the one the request was admitted to, and only an administrator decides.
  expect([(await decide('approve', { project: '' })).body.refused, (await decide('approve', { project: '?project=proj_2' })).body.refused, (await decide('approve', { sub: MEMBER })).status]).toEqual(['not_open', 'not_open', 403]);
  expect(await decided()).toEqual([]);

  const ended = (status: string) => sqlite.run("UPDATE agent_runs SET status=?1,started_at=?2,completed_at=?2+1,error=IIF(?1='failed','again',NULL) WHERE status IN ('queued','running','pending')", [status, Date.now()]);
  expect(await decide('approve')).toMatchObject({ status: 200 });
  expect(await signal()).toMatchObject({ standing: 'repairing', decision: { choice: 'approve', outcome: 'running' } });
  expect((await decide('approve')).body.refused).toBe('not_offered');
  expect(sqlite.query("SELECT COUNT(*) AS n FROM agent_runs WHERE status IN ('queued','running','pending')").get()).toEqual({ n: 1 });

  ended('failed');
  expect(await signal()).toMatchObject({ standing: 'needs_person', failures: 3, decision: { choice: 'approve', outcome: 'failed' } });
  expect((await decide('approve')).status).toBe(200);
  ended('completed');
  expect(await signal()).toBeUndefined();
  const all = await decided();
  expect(all).toMatchObject([{ outcome: 'worked', canUndo: false }, { outcome: 'failed', canUndo: false }]);
  // A decision names its signal and carries nothing a run said.
  expect(Object.keys(all[0]!.facts).sort()).toEqual(['failures', 'projectId', 'since', 'subjects', 'task']);
});

it('decides about nothing but what the person was shown', async () => {
  const { sqlite, fails, signal, decide, decided } = deployment();
  const shown = await signal();
  fails('run_3', Date.now() - 60_000);
  for (const choice of ['approve', 'leave', 'turn_off']) expect((await decide(choice, { shown })).body.refused).toBe('changed');
  expect([await decided(), (await signal())!.standing, sqlite.query("SELECT COUNT(*) AS n FROM agent_runs WHERE status<>'failed'").get()]).toEqual([[], 'needs_person', { n: 0 }]);
  expect((await decide('leave')).status).toBe(200);
});

it('follows an approved repair to the next login when one refuses it', async () => {
  const { sqlite, signal, decide } = deployment();
  await decide('approve');
  const [{ id }] = sqlite.query("SELECT id FROM agent_runs WHERE status<>'failed'").all() as [{ id: string }];
  const refused = (run: string, next: string) => {
    sqlite.run("UPDATE agent_runs SET status='failed',started_at=?1,completed_at=?1+1,error='refused',run_context=json_object('fallbackRunId',?2) WHERE id=?3", [Date.now(), next, run]);
    sqlite.run("INSERT INTO agent_runs(project_id,id,agent_id,task,status,queued_at) VALUES('proj_1',?,'myco-agent',?,'queued',?)", [next, SEED, Date.now()]);
  };
  refused(id, 'second');
  expect(await signal()).toMatchObject({ standing: 'repairing', decision: { outcome: 'running' } });
  refused('second', 'third');
  expect(await signal()).toMatchObject({ standing: 'repairing', decision: { outcome: 'running' } });
  expect((await decide('approve')).body.refused).toBe('not_offered');
  sqlite.run("UPDATE agent_runs SET status='failed',started_at=?1,completed_at=?1+1,error='again' WHERE id='third'", [Date.now()]);
  expect(await signal()).toMatchObject({ standing: 'needs_person', decision: { outcome: 'failed' } });
});

it('starts no second repair from a page opened before the first one, which failed for the same reason', async () => {
  const { db, sqlite, ask } = deployment(), REASON = 'the worker failed while driving the run (repository_unprepared)', CONTEXT = '{"repositoryFailureCode":"access_refused"}';
  const fails = (id: string, at: number) => sqlite.run(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,started_at,completed_at,error,error_code,run_context,dispatch_spec)
    VALUES('proj_1',?,'myco-agent','canopy-map','failed',?,?,?,'repository_unprepared',?,'{"actor":"clock"}')`, [id, at, at + 1, REASON, CONTEXT]);
  await settingsWriter(db).setLeaf('agent.scheduled_tasks_enabled', false, 'operator', Date.now());
  fails('map_1', Date.now() - 2 * HOUR);
  fails('map_2', Date.now() - HOUR);
  const read = async () => ((await ask('/api/signals')).body as SignalsAnswer).items.find((item) => item.kind === 'repository_preparation_failed')!;
  const approve = async ({ kind, key, seen }: Signal) => ask(`/api/signals/decisions${OF}`, { kind, key, seen, choice: 'approve' });
  const shown = await read();
  expect((await approve(shown)).status).toBe(200);
  sqlite.run("UPDATE agent_runs SET status='failed',started_at=?1,completed_at=?1+1,error=?2,error_code='repository_unprepared',run_context=?3 WHERE status IN ('queued','running','pending')", [Date.now(), REASON, CONTEXT]);
  expect(await read()).toMatchObject({ standing: 'needs_person', decision: { choice: 'approve', outcome: 'failed' } });
  expect((await approve(shown)).body.refused).toBe('changed');
  expect((await approve(await read())).status).toBe(200);
});

it('leaves a signal alone until it gets worse, or until the no is taken back', async () => {
  const { fails, ask, signal, decide, decided } = deployment();
  const left = await decide('leave');
  expect(await signal()).toMatchObject({ standing: 'noted' });
  expect((await signal())!.choices).toBeUndefined();
  fails('run_3', Date.now() - HOUR / 2);
  expect((await signal())!.standing).toBe('noted');
  // It is taken back under its own project, once.
  const undo = (project: string) => ask(`/api/signals/decisions/${left.body.id}/undo${project}`, {});
  expect([(await undo('')).body.refused, (await undo('?project=proj_2')).body.refused, (await undo(OF)).status]).toEqual(['not_open', 'not_open', 200]);
  expect(await signal()).toMatchObject({ standing: 'needs_person' });
  expect((await undo(OF)).body.refused).toBe('not_open');

  await decide('leave');
  for (const id of ['run_4', 'run_5']) fails(id, Date.now() - HOUR / 4);
  expect((await signal())!.standing).toBe('noted');
  fails('run_6', Date.now() - HOUR / 5);
  expect(await signal()).toMatchObject({ standing: 'needs_person', decision: { choice: 'leave' } });
  expect(await decided()).toMatchObject([{ choice: 'leave', undone: false, canUndo: true }, { choice: 'leave', undone: true, canUndo: false }]);
  expect((await ask('/api/signals/decisions?project=proj_2')).body.decisions).toEqual([]);

  // An earlier no does not come back once a later one is taken back.
  const again = await decide('leave');
  await ask(`/api/signals/decisions/${again.body.id}/undo${OF}`, {});
  expect((await signal())!.standing).toBe('needs_person');
});

it('takes one decision of two people who decide at once, and starts nothing that is not on record', async () => {
  const f = deployment(), store = f.env.MYCO_DB, running = () => f.sqlite.query("SELECT COUNT(*) AS n FROM agent_runs WHERE status IN ('queued','running','pending')").get();
  // Another administrator's decision lands between this one's reading of the signal and its record.
  let other: Awaited<ReturnType<typeof f.decide>> | undefined;
  const meanwhile = changingAtStatement(store as never, 'signalDecisions.keep', async () => { f.env.MYCO_DB = store; other = await f.decide('leave'); });
  f.env.MYCO_DB = meanwhile.store as never;
  const late = await f.decide('approve');
  expect([meanwhile.landed(), other?.status, late.body.refused, running()]).toEqual([true, 200, 'not_open', { n: 0 }]);
  expect(await f.decided()).toMatchObject([{ choice: 'leave' }]);

  const g = deployment();
  g.env.MYCO_DB = failingStatement(g.env.MYCO_DB, 'signalDecisions.keep').store as never;
  expect((await g.decide('approve')).status).toBe(503);
  expect(g.sqlite.query("SELECT COUNT(*) AS n FROM agent_runs WHERE status IN ('queued','running','pending')").get()).toEqual({ n: 0 });
});

it('starts nothing while it cannot be read whether the approved repair still runs', async () => {
  const { env, sqlite, decide } = deployment();
  await decide('approve');
  env.MYCO_DB = failingStatement(env.MYCO_DB, 'runs.statuses').store as never;
  expect((await decide('approve')).status).toBe(503);
  expect(sqlite.query("SELECT COUNT(*) AS n FROM agent_runs WHERE status IN ('queued','running','pending')").get()).toEqual({ n: 1 });
});

it('follows a repair whose start went unanswered, and asks again where nothing was started', async () => {
  const minutesLater = (f: ReturnType<typeof deployment>) => f.sqlite.run('UPDATE signal_decisions SET decided_at=decided_at-120000');
  const interrupted = async (when: 'before' | 'after') => {
    const f = deployment(), store = f.env.MYCO_DB;
    f.env.MYCO_DB = failingStatement(store, 'runs.queueRecordWrite', { when }).store as never;
    expect((await f.decide('approve')).status).toBe(503);
    f.env.MYCO_DB = store;
    expect(await f.signal()).toMatchObject({ standing: 'repairing' });
    return f;
  };
  const started = await interrupted('after');
  minutesLater(started);
  expect(await started.signal()).toMatchObject({ standing: 'repairing', decision: { outcome: 'running' } });
  expect((await started.decide('approve')).body.refused).toBe('not_offered');
  expect(started.sqlite.query("SELECT COUNT(*) AS n FROM agent_runs WHERE status='queued'").get()).toEqual({ n: 1 });

  const nothing = await interrupted('before');
  // Nothing stored changes when it is given up, so a page that shows it reads again by then.
  for (const path of ['/api/signals', '/api/signals/decisions']) expect((await nothing.ask(path)).body.readAgainAt).toBeLessThan(Date.now() + 90_000);
  minutesLater(nothing);
  expect(await nothing.signal()).toMatchObject({ standing: 'needs_person', decision: { outcome: 'unknown' } });
});

it('follows the store check and the update a person approved', async () => {
  const f = deployment(), now = Date.now();
  f.sqlite.run('INSERT OR REPLACE INTO schema_meta(key,value) VALUES(?,?)', ['maintenance.optimize', JSON.stringify({ runId: 'old', check: 'optimize', trigger: 'owner', state: 'failed', startedAt: now - HOUR, claimExpiresAt: null,
    holder: null, finishedAt: now - HOUR, errorClass: 'db', findings: [], findingsOmitted: 0, measurements: [], powerState: null })]);
  f.sqlite.run("INSERT INTO server_operator(id,machine_id,member_id,bound_at,generation,fingerprint,serving_version,serving_release) VALUES(1,'machine_a','mem_a',0,'first','proof_a','v1','2.0.0')");
  f.sqlite.run(`INSERT INTO server_update_requests(id,protocol,release,channel,requested_at,policy_revision,state,attempt,predecessor,accepted_at,result,reason,next_step)
    VALUES('u1',1,'99.0.0','stable',1,0,'settled','a1','v1',1,'failed','it stopped','Try again.')`);
  for (const kind of ['store_check', 'server_update']) {
    const shown = ((await f.ask('/api/signals')).body as SignalsAnswer).items.find((item) => item.kind === kind)!;
    expect(await f.ask('/api/signals/decisions', { kind, key: shown.key, seen: shown.seen, choice: 'approve' })).toMatchObject({ status: 200 });
  }
  // By then, one whose repair cannot be found reads as unknown.
  f.sqlite.run('UPDATE signal_decisions SET decided_at=decided_at-120000');
  const outcomes = Object.fromEntries((await f.decided()).map(({ facts, outcome }) => ['check' in facts ? 'check' : 'update', outcome]));
  expect(outcomes).toEqual({ check: 'worked', update: 'running' });
});

it('tells what was left alone again when it is a new occurrence, or worse', () => {
  const worse = <K extends SignalKind>(kind: K, was: Partial<SignalFacts[K]>, now: Partial<SignalFacts[K]>) => (SIGNALS[kind] as SignalDeclaration<K>).leave!.worse({ ...was, ...now } as never, was, 100);
  const failing = { failures: 5, since: 50, subjects: 1 };
  expect({
    asLeft: worse('outcome_failed', failing, {}), oneMoreFails: worse('outcome_failed', failing, { failures: 8, since: 40, subjects: 2 }),
    anotherFails: worse('outcome_failed', failing, { since: 40 }), oneOfTwoRecovered: worse('outcome_failed', { ...failing, subjects: 2 }, { since: 60, subjects: 1 }), failsSinceThen: worse('outcome_failed', { ...failing, subjects: 2 }, { since: 120, subjects: 1 }),
    repositoryStill: worse('repository_preparation_failed', { failures: 2, code: 'checkout_failed', okAt: 10 }, { failures: 8 }), repositoryWorkedBetween: worse('repository_preparation_failed', { failures: 2, code: 'checkout_failed', okAt: 10 }, { okAt: 110 }),
    repositoryOtherReason: worse('repository_preparation_failed', { failures: 2, code: 'checkout_failed', okAt: 10 }, { code: 'access_refused' }),
    fewerOfMany: worse('people_in_no_project', { people: 150, memberIds: ['a', 'b'] }, { people: 149, memberIds: ['b', 'c'] }), moreOfMany: worse('people_in_no_project', { people: 150, memberIds: ['a', 'b'] }, { people: 151 }),
    samePeople: worse('people_in_no_project', { people: 1, memberIds: ['a'] }, {}), somebodyElse: worse('people_in_no_project', { people: 1, memberIds: ['a'] }, { memberIds: ['b'] }),
    budgetAsLeft: worse('budget_holds_work', { requiredUsd: 6, budgetRevision: 1 }, {}), needsMore: worse('budget_holds_work', { requiredUsd: 6, budgetRevision: 1 }, { requiredUsd: 12 }), budgetRaisedAndPutBack: worse('budget_holds_work', { requiredUsd: 6, budgetRevision: 1 }, { budgetRevision: 3 }),
    sameUpdate: worse('server_update', { outcome: 'failed', requestId: 'one' }, {}), nextUpdate: worse('server_update', { outcome: 'failed', requestId: 'one' }, { requestId: 'two' }),
  }).toEqual({
    asLeft: false, oneMoreFails: true, anotherFails: true, oneOfTwoRecovered: false, failsSinceThen: true, repositoryStill: false, repositoryWorkedBetween: true, repositoryOtherReason: true,
    fewerOfMany: false, moreOfMany: true, samePeople: false, somebodyElse: true, budgetAsLeft: false, needsMore: true, budgetRaisedAndPutBack: true, sameUpdate: false, nextUpdate: true,
  });
});

it('tells an open page of a person when a machine of theirs reports, and nothing of another’s', async () => {
  const f = deployment(), now = Date.now();
  for (const n of [2, 3]) f.sqlite.run('INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES(?,?,?)', [`machine_${n}`, `mem_machine_${n}`, now]);
  const marks = async () => { const { mine, ...rest } = (await f.ask('/api/work/now', undefined, MEMBER)).body.marks; return { mine, rest }; };
  const report = (machine: string) => recordProvisionedHarnessReport(f.db, machine, { harnesses: [{ id: 'codex', provisioned: true, state: 'binary_missing', action: 'Run myco setup.' }] }, now);
  const before = await marks();
  await report('machine_2');
  expect(await marks()).toEqual(before);
  await report('machine_3');
  const after = await marks();
  expect([after.mine === before.mine, after.rest]).toEqual([false, before.rest]);
});

it('turns the work off for its project, and on again when that is taken back', async () => {
  const { db, ask, signal, decide, decided } = deployment();
  const on = async () => (await ask('/api/projects/proj_1/capabilities')).body.capabilities.vault_evolution;
  await decide('turn_off');
  expect([await on(), await signal()]).toEqual([false, undefined]);
  const [{ id }] = await decided() as [DecisionsAnswer['decisions'][number]];
  await ask(`/api/signals/decisions/${id}/undo${OF}`, {});
  expect([await on(), (await signal())?.standing]).toEqual([true, 'needs_person']);

  // A switch somebody set since stays as they left it.
  const off = await decide('turn_off'), set = (enabled: boolean) => settingsWriter(db).setCapability('proj_1', 'vault_evolution', enabled, 'mem_machine_2', Date.now());
  await set(true);
  await set(false);
  expect((await ask(`/api/signals/decisions/${off.body.id}/undo${OF}`, {})).body.refused).toBe('not_done');
  expect(await on()).toBe(false);
});

it('keeps the record and the switch together when the store fails between them', async () => {
  const f = deployment(), store = f.env.MYCO_DB;
  const on = async () => (await f.ask('/api/projects/proj_1/capabilities')).body.capabilities.vault_evolution;
  const failingAt = async (statement: string, act: () => Promise<{ status: number }>) => {
    f.env.MYCO_DB = failingStatement(store, statement).store as never;
    const { status } = await act();
    f.env.MYCO_DB = store;
    return status;
  };
  const undo = async () => f.ask(`/api/signals/decisions/${(await f.decided())[0]!.id}/undo${OF}`, {});

  for (const statement of ['settings.capabilityPut', 'signalDecisions.keep']) {
    expect([await failingAt(statement, () => f.decide('turn_off')), await on(), (await f.signal())?.standing, await f.decided()]).toEqual([503, true, 'needs_person', []]);
  }
  expect((await f.decide('turn_off')).status).toBe(200);
  for (const statement of ['settings.capabilityPut', 'signalDecisions.undo']) {
    expect([await failingAt(statement, undo), await on(), (await f.decided())[0]!.undone]).toEqual([503, false, false]);
  }
  expect([(await undo()).status, await on(), (await f.decided())[0]!.undone]).toEqual([200, true, true]);
});

it('turns nothing off for the later of two people who decide at once', async () => {
  const f = deployment(), store = f.env.MYCO_DB;
  const meanwhile = changingAtStatement(store as never, 'signalDecisions.keep', async () => { f.env.MYCO_DB = store; await f.decide('leave'); });
  f.env.MYCO_DB = meanwhile.store as never;
  const late = await f.decide('turn_off');
  expect([meanwhile.landed(), late.body.refused, (await f.ask('/api/projects/proj_1/capabilities')).body.capabilities.vault_evolution]).toEqual([true, 'not_open', true]);
  expect(await f.decided()).toMatchObject([{ choice: 'leave' }]);
});

it('learns again from the session whose run failed', async () => {
  const f = deployment();
  f.sqlite.run("INSERT INTO agent_runs(project_id,id,agent_id,task,status,started_at,completed_at,error,subject) VALUES('proj_1','run_9','myco-agent','extract-curate','failed',?,?,'it stopped','session:the-one')", [Date.now() - HOUR, Date.now() - HOUR + 1]);
  const shown = ((await f.ask('/api/signals')).body as SignalsAnswer).items.find(({ key }) => key === '["proj_1","extract-curate"]')!;
  expect(await f.decide('approve', { shown })).toMatchObject({ status: 200 });
  expect(f.sqlite.query("SELECT json_extract(dispatch_spec,'$.params.session_id') AS session FROM agent_runs WHERE task='extract-curate' AND status<>'failed'").all()).toEqual([{ session: 'the-one' }]);
});

it('tells every signal as if nobody had decided while decisions cannot be read', async () => {
  const f = deployment();
  await f.decide('leave');
  f.env.MYCO_DB = failingStatement(f.env.MYCO_DB, 'signalDecisions.standing').store as never;
  expect(await f.signal()).toMatchObject({ standing: 'needs_person' });
});

it('asks a person alone about their own machine, and only tells an administrator of it', async () => {
  const f = deployment(), [LIN, MACHINE] = ['mem_machine_3', 'machine_3'], now = Date.now();
  f.sqlite.run("INSERT INTO machine_claims(machine_id,member_id,claimed_at,label) VALUES(?,?,?,'Lin laptop')", [MACHINE!, LIN!, now]);
  const { tokenId } = await issueMemberToken(f.db, { memberId: LIN!, machineId: MACHINE! }, now);
  const broken = (id: string) => ({ id, provisioned: true as const, state: 'binary_missing' as const, action: 'Run myco setup.' });
  await recordProvisionedHarnessReport(f.db, MACHINE!, { harnesses: [broken('codex')] }, now);
  const standing = async (path: string, sub: string) => ((await f.ask(path, undefined, sub)).body as SignalsAnswer).items.filter((item) => item.kind === 'harness_needs_repair').map((item) => item.standing);
  const mine = (body: object, sub: string, machine = MACHINE) => f.ask(`/api/machines/${machine}/signals/decisions`, body, sub);
  const [{ kind, key, seen }] = ((await f.ask('/api/signals/mine', undefined, MEMBER)).body as SignalsAnswer).items as [Signal], leave = { kind, key, seen, choice: 'leave' };

  expect([await standing('/api/signals/mine', MEMBER), await standing('/api/signals', ADMIN), await standing('/api/signals/mine', ADMIN)]).toEqual([['needs_person'], ['noted'], []]);
  expect(((await f.ask('/api/signals/mine', undefined, MEMBER)).body as SignalsAnswer).items).toHaveLength(1);
  // An agent of theirs is told the same.
  await enterProjects(f.db, LIN!, 'proj_1');
  const tool = await callTool(asCaller(f.serverEnv, { kind: 'member', memberId: LIN!, machineId: MACHINE!, tokenId }, { projectId: 'proj_1', now }), 'myco_cortex', { op: 'signals' });
  expect(tool.result).toMatchObject({ items: [{ kind: 'harness_needs_repair', standing: 'needs_person' }], storage: null });

  // Nobody else decides about it, by either way in, and the person decides nothing else by theirs.
  expect([(await mine(leave, ADMIN)).status, (await f.ask('/api/signals/decisions', leave)).body.refused, (await f.ask('/api/signals/decisions', leave, MEMBER)).status]).toEqual([404, 'not_open', 403]);
  expect((await mine({ kind: 'outcome_failed', key: (await f.signal())!.key, seen: '', choice: 'leave' }, MEMBER)).body.refused).toBe('not_open');

  const left = await mine(leave, MEMBER);
  expect([left.status, await standing('/api/signals/mine', MEMBER)]).toEqual([200, ['noted']]);
  expect([((await f.ask(`/api/machines/${MACHINE}/signals/decisions`, undefined, MEMBER)).body as DecisionsAnswer).decisions.map(({ id }) => id), await f.decided()]).toEqual([[left.body.id], []]);
  // However many they made since about another machine of theirs.
  for (let i = 0; i < 25; i += 1) f.sqlite.run("INSERT INTO signal_decisions(id,kind,signal_key,facts,choice,decided_at,decided_by) VALUES(?1,'harness_needs_repair',?1,'{\"machineId\":\"other\"}','leave',?2,?3)", [`other_${i}`, now + HOUR, LIN!]);
  expect(((await f.ask(`/api/machines/${MACHINE}/signals/decisions`, undefined, MEMBER)).body as DecisionsAnswer).decisions.map(({ id }) => id)).toEqual([left.body.id]);
  expect((await f.ask(`/api/machines/${MACHINE}/signals/decisions`)).status).toBe(404);
  expect((await f.ask(`/api/signals/decisions/${left.body.id}/undo`, {})).body.refused).toBe('not_open');
  expect((await f.ask(`/api/machines/${MACHINE}/signals/decisions/${left.body.id}/undo`, {}, MEMBER)).status).toBe(200);
  expect(await standing('/api/signals/mine', MEMBER)).toEqual(['needs_person']);
});
