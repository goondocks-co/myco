/**
 * The open signals (`/api/signals`): what is not as it should be, and whether a person has a step to take for it.
 *
 * Only an administrator reads them. Every check reads the state a problem is in, so a failure something later recovered
 * from is never told: the search index counts only when it is actually behind, a failed outcome only while no later
 * run of its task completed, and a learning run that failed having saved spores is not a failed outcome.
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { tryNameMemberFromLogin, revokeMember } from '@myco-server-worker/auth/members-admin.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { setAgents } from './helpers/agents-list.js';
import { failingStatement } from './helpers/store-faults.js';
import { MEMBER_SUB, OWNER_ENV, ownerCookie, seedMemberRoleAccount } from './helpers/owner.js';
import worker from '@myco-server-worker/index.js';
import { loginFailed } from '@goondocks/myco-shared/run-holds';
import type { SignalFacts, SignalKind } from '@goondocks/myco-shared/signals';
import { openSignal, readSignals } from '@myco-server-worker/core/signals/answer.js';
import { REPAIR_CHANCE_MS } from '@myco-server-worker/core/signals/contract.js';
import { SIGNALS } from '@myco-server-worker/core/signals/registry.js';
import { standingOf } from '@myco-server-worker/core/signals/standing.js';
import { completeBudgetMigration } from '@myco-server-worker/db/meta/budget-activation.js';
import { PARSER_VERSION } from '@myco-server-worker/constants.js';
const PARSE_STOP_GENERATION=2;

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function harness() {
  const fixture = sqliteEnv();
  const env = { ...fixture.env, ...OWNER_ENV };
  const { sqlite } = fixture;
  sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('agent_1', 'a', 'built-in', 1, ?)`, [NOW]);
  const run = (project: string, id: string, task: string, status: string, at: number, over: { heldBy?: string; queuedAt?: number } = {}) =>
    sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at, completed_at, queued_at, held_by, error)
                VALUES (?, ?, 'agent_1', ?, ?, ?, ?, ?, ?, ?)`,
    [project, id, task, status, status === 'queued' ? null : at, status === 'queued' || status === 'running' ? null : at + 1000,
      over.queuedAt ?? (status === 'queued' ? at : null), over.heldBy ?? null, status === 'failed' ? 'the run ended without its artifact' : null]);
  const spore = (project: string, id: string, author: string) => {
    sqlite.run(`INSERT OR IGNORE INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES (?, 's1', 'm1', 'tok_1', ?, ?)`, [project, NOW, NOW]);
    sqlite.run(`INSERT INTO spores (project_id, id, agent_id, session_id, observation_type, status, content, author, created_at) VALUES (?, ?, 'agent_1', 's1', 'gotcha', 'active', 'x', ?, ?)`, [project, id, author, NOW]);
  };
  const publication = () => sqlite.run(`INSERT INTO transcript_publication(project_id,transcript_id,generation,session_id,published_offset,record_scheme,parser_version,state,failure,updated_at,diagnostic)
    SELECT t.project_id,t.transcript_id,d.generation,t.session_id,t.parsed_offset,'source-record-v1',t.parser_version,
      CASE WHEN t.parse_error='awaiting_bytes' THEN 'awaiting' ELSE 'failed' END,t.parse_error,t.parse_failed_at,
      json_extract(t.parser_context,'$.mycoParserFailure') FROM transcripts t JOIN session_documents d ON d.project_id=t.project_id AND d.session_id=t.session_id
    WHERE t.parse_error IS NOT NULL AND t.parser_context IS NOT NULL
    ON CONFLICT(project_id,transcript_id,generation) DO UPDATE SET diagnostic=excluded.diagnostic`);
  const read = (now = NOW, over: Record<string, unknown> = {}) => readSignals({ ...fixture.serverEnv, ...over } as never, now);
  const kinds = async (now = NOW, over: Record<string, unknown> = {}) => (await read(now, over)).items.map((i) => i.kind);
  return { fixture, env, sqlite, run, spore, read, kinds, publication };
}

describe('Signals', () => {
  it('answers an administrator and refuses a member who is not one', async () => {
    const { env, sqlite, fixture } = harness();
    seedMemberRoleAccount(sqlite);
    const get = async (sub?: string) => {
      const res = await worker.fetch(new Request('https://s/api/signals', { headers: { cookie: await ownerCookie(fixture.db, Date.now(), sub), 'cf-connecting-ip': '1.2.3.4' } }), env);
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };
    expect(await get()).toMatchObject({ status: 200, body: { items: [], unavailable: [] } });
    expect(await get(MEMBER_SUB)).toMatchObject({ status: 403, body: { error: 'not_admin' } });
  });

  it('tells two open signals of a kind apart, also where their logins have one name', () => {
    const key = <K extends SignalKind>(kind: K, facts: Partial<SignalFacts[K]>) => openSignal(kind, facts as never, NOW).key;
    const moved = (toEntry: string) => key('agent_took_over', { runnerId: 'rn_1', from: 'codex', fromLogin: 'Work', fromEntry: 'one', to: 'codex', toLogin: 'Work', toEntry, reason: 'usage_limit:codex' });
    expect(new Set([moved('two'), moved('three')]).size).toBe(2);
    expect(new Set([['turn-cards'], ['extract-curate']].map((tasks) => key('agent_work_stopped', { tasks }))).size).toBe(2);
  });

  it('asks a person only for what Myco cannot put right by itself, and only where there is a step to take', () => {
    const standing = <K extends SignalKind>(kind: K, facts: Partial<SignalFacts[K]>): unknown => standingOf(SIGNALS[kind] as never, facts as never, NOW);
    const asks = (step: string) => ({ standing: 'needs_person', step });
    const check = (facts: Partial<SignalFacts['store_check']>) => standing('store_check', { scheduled: true, rerunning: false, unfinished: 1, ...facts });
    const longAgo = NOW - REPAIR_CHANCE_MS;
    expect({
      retrying: standing('outcome_failed', { retrying: true, startable: true }),
      triesSpent: standing('outcome_failed', { retrying: false, startable: true }),
      notStartableByHand: standing('outcome_failed', { retrying: false, startable: false }),
      usageLimit: standing('agent_took_over', { reason: loginFailed('claude-code', null, 'usage_limit') }),
      signedOut: standing('agent_took_over', { reason: 'agent_signed_out:claude-code' }),
      refusedKey: standing('decision_provider_held', { needsKey: true }),
      providerDown: standing('decision_provider_held', { needsKey: false, since: NOW }),
      providerDownForLong: standing('decision_provider_held', { needsKey: false, since: longAgo }),
      finding: check({ state: 'findings' }),
      unfinishedAndDueAgain: check({ state: 'failed' }),
      unfinishedAndNeverDue: check({ state: 'failed', scheduled: false }),
      unfinishedTimeAndAgain: check({ state: 'failed', unfinished: 3 }),
      searchBehind: standing('search_index_behind', { cause: 'updates_failing', since: NOW }),
      searchBehindForLong: standing('search_index_behind', { cause: 'updates_failing', since: longAgo }),
      textWaitingForLong: standing('search_index_behind', { cause: 'text_waiting', since: longAgo }),
      oneJobOfTwoForLong: standing('job_failing', { jobs: [{ since: longAgo } as never, { since: NOW } as never] }),
      quickJobsKey: standing('quick_jobs_held', { hold: { reason: 'none' } as never }),
      quickJobsProvider: standing('quick_jobs_held', { hold: { reason: 'not_offered' } as never }),
      runTextWaiting: standing('run_body_stuck', { bodies: [{ failures: 40, since: 0 } as never] }),
      peoplePlaced: standing('people_placed', {}),
      noMachine: standing('work_untaken', { reason: 'no_runner', since: NOW }),
      machineBehindServer: standing('work_untaken', { reason: 'server_behind', since: NOW }),
      agentSignedOut: standing('work_untaken', { reason: 'not_signed_in', since: NOW }),
      dueForAMachine: standing('work_untaken', { reason: 'ready', since: NOW }),
      dueForAMachineForLong: standing('work_untaken', { reason: 'ready', since: longAgo }),
      budgetSpent: standing('budget_reached', {}),
      noRoomInBudget: standing('budget_holds_work', { reason: 'budget' }),
      budgetTooSmall: standing('budget_holds_work', { reason: 'budget_too_small' }),
      loginEndsInAMonth: standing('login_ending', { within: 'month' }),
      loginEndsInAWeek: standing('login_ending', { within: 'week' }),
    }).toEqual({
      retrying: { standing: 'repairing' }, triesSpent: asks('try_again'), notStartableByHand: asks('look_at_run'),
      usageLimit: { standing: 'noted' }, signedOut: asks('choose_agents'),
      refusedKey: asks('replace_key'), providerDown: { standing: 'repairing' }, providerDownForLong: asks('choose_decision_model'),
      finding: asks('run_store_check'), unfinishedAndDueAgain: { standing: 'repairing' }, unfinishedAndNeverDue: asks('run_store_check'),
      unfinishedTimeAndAgain: asks('run_store_check'), searchBehind: { standing: 'repairing' }, searchBehindForLong: asks('look_at_search'), textWaitingForLong: asks('report_fault'), oneJobOfTwoForLong: asks('report_fault'),
      quickJobsKey: asks('replace_key'), quickJobsProvider: asks('choose_quick_jobs'),
      runTextWaiting: { standing: 'repairing' }, peoplePlaced: { standing: 'noted' },
      noMachine: asks('provide_runner'), machineBehindServer: asks('match_versions'), agentSignedOut: asks('choose_agents'),
      dueForAMachine: { standing: 'repairing' }, dueForAMachineForLong: asks('report_fault'),
      budgetSpent: { standing: 'noted' }, noRoomInBudget: { standing: 'noted' }, budgetTooSmall: asks('raise_budget'),
      loginEndsInAMonth: { standing: 'noted' }, loginEndsInAWeek: asks('renew_login'),
    });
  });

  it('asks for a budget that lets every run it holds go', async () => {
    const { fixture, sqlite, read } = harness();
    await completeBudgetMigration(fixture.db, NOW);
    for (const [project, usd] of [['proj_1', 400], ['proj_2', 250]] as const) {
      sqlite.run('INSERT OR IGNORE INTO projects(project_id,name,created_at) VALUES(?1,?1,1)', [project]);
      sqlite.run(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,origin,queued_at,held_by,run_context)
        VALUES(?1,?2,'agent_1','extract-curate','queued','automatic',?3,'budget',json_object('budgetEstimateUsd',?4))`, [project, `held_${usd}`, NOW, usd]);
    }
    expect((await read()).items.filter(({ kind }) => kind === 'budget_holds_work')).toMatchObject([{ reason: 'budget_too_small', requiredUsd: 400 }]);
    sqlite.close();
  });

  it('tells of work no machine takes once it has waited, of a login before it ends and of a part that is not set up, each with its step', async () => {
    const { fixture, sqlite, run, read, kinds } = harness();
    const told = async (now = NOW, over = {}): Promise<unknown[]> => (await read(now, over)).items.map(({ kind, affects, stops = false, ...item }) => ({ kind, affects, stops, step: 'step' in item ? item.step : null }));
    run('proj_1', 'learn', 'extract-curate', 'queued', NOW);
    expect(await told(NOW + 29 * MINUTE)).toEqual([]);
    expect(await told(NOW + 31 * MINUTE)).toEqual([{ kind: 'work_untaken', affects: 'runners', stops: true, step: 'provide_runner' }]);
    // So is work no machine may take until somebody signs in, and work of a Project behind many busier ones.
    sqlite.run("UPDATE agent_runs SET held_by='agent_signed_out:claude-code' WHERE id='learn'");
    for (let i = 0; i < 30; i += 1) {
      sqlite.run('INSERT INTO projects(project_id,name,created_at) VALUES(?1,?1,?2)', [`busier_${i}`, NOW]);
      run(`busier_${i}`, `running_${i}`, 'canopy-map', 'running', NOW);
    }
    expect((await kinds(NOW + 31 * MINUTE)).filter((kind) => kind === 'work_untaken')).toHaveLength(1);
    sqlite.run("DELETE FROM agent_runs WHERE id<>'learn'");
    sqlite.run("UPDATE projects SET archived_at=1 WHERE project_id='proj_1'");
    expect(await told(NOW + 31 * MINUTE)).toEqual([]);

    await setAgents(fixture.db, [{ agent: 'claude-code' }], NOW);
    sqlite.run('UPDATE logins SET ends_at=?', [NOW + 20 * 24 * HOUR]);
    const login = { kind: 'login_ending', affects: 'runners', stops: false };
    expect([await told(NOW - 15 * 24 * HOUR), await told(NOW), await told(NOW + 14 * 24 * HOUR), await told(NOW + 21 * 24 * HOUR)])
      .toEqual([[], [{ ...login, step: null }], [{ ...login, step: 'renew_login' }], [{ ...login, step: 'renew_login' }]]);

    const platform = { ...fixture.serverEnv.platform, capabilities: () => [{ capability: 'blob-store', present: false, operatorNames: ['BUCKET'] }, { capability: 'harness-runtime', present: false, operatorNames: [] }] };
    expect((await read(NOW, { platform })).items).toContainEqual(expect.objectContaining({ kind: 'setup_incomplete', missing: ['blob-store'], step: 'finish_setup' }));
    sqlite.close();
  });

  it('asks for a repository by itself only where the project has a remote, and always where a person turned the code map on', async () => {
    const { sqlite, read } = harness();
    const asked = async () => (await read()).items.filter((item) => item.kind === 'repository_missing').map((item) => (item as { projectId: string }).projectId);
    sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('agent.scheduled_tasks_enabled','true',1,'owner')");
    expect(await asked()).toEqual([]);
    sqlite.run("INSERT INTO project_remotes (remote, project_id, first_seen_at, bound_by) VALUES ('github.com/example/one', 'proj_1', 0, 'mem_1')");
    expect(await asked()).toEqual(['proj_1']);
    sqlite.run('DELETE FROM project_remotes');
    sqlite.run("INSERT INTO project_capabilities(project_id,capability,enabled,updated_at,updated_by) VALUES('proj_1','canopy',1,1,'owner')");
    expect(await asked()).toEqual(['proj_1']);
    sqlite.close();
  });

  it('hands a job of the server to a person once it has failed for a day, and lets it go once it works', async () => {
    const { sqlite, read } = harness();
    const failing = async (now: number) => (await read(now)).items.find((item) => item.kind === 'job_failing')?.standing;
    sqlite.run(`INSERT INTO job_failures(job,failures,first_failed_at,last_failed_at,reason) VALUES('spore-curation',9,?,?,'transient')`, [NOW - HOUR, NOW]);
    const handedOver = NOW - HOUR + REPAIR_CHANCE_MS;
    expect([await failing(handedOver - 1), await failing(handedOver)]).toEqual(['repairing', 'needs_person']);
    sqlite.run('DELETE FROM job_failures');
    expect(await failing(handedOver)).toBeUndefined();
    sqlite.close();
  });

  it('counts an accepted update as stuck by time alone, and has an open page read again although nothing announces it', async () => {
    const { sqlite, read } = harness();
    sqlite.run(`INSERT INTO server_update_requests(id,protocol,release,channel,requested_at,requested_by,policy_revision,state,attempt,predecessor,accepted_at) VALUES('up',1,'2.0.1','stable',?1,'mem_1',0,'accepted','at_1','2.0.0',?1)`, [NOW]);
    const { items, readAgainAt } = await read(NOW + MINUTE);
    expect(items).toEqual([]);
    expect(readAgainAt! - NOW).toBeWithin(MINUTE, HOUR);
    expect((await read(NOW + 24 * HOUR)).items).toEqual([expect.objectContaining({ kind: 'server_update', outcome: 'stuck' })]);
    sqlite.close();
  });

  it('keeps a failed update open, under repair, while it is asked for again', async () => {
    const { sqlite, read } = harness();
    const asked = (id: string, release: string) => sqlite.run(`INSERT INTO server_update_requests(id,protocol,release,channel,requested_at,requested_by,policy_revision,state) VALUES(?,1,?,'stable',?,'mem_1',0,'pending')`, [id, release, NOW]);
    const told = async () => (await read()).items.map(({ kind, standing, ...facts }) => [kind, standing, 'outcome' in facts && facts.outcome]);
    asked('one', '99.0.0');
    sqlite.run(`UPDATE server_update_requests SET state='settled',attempt='at_1',predecessor='2.0.0',accepted_at=?1,result='failed',reason='It stopped.',next_step='Ask again.',reported_at=?1`, [NOW]);
    expect(await told()).toEqual([['server_update', 'needs_person', 'failed']]);
    asked('two', '99.0.0');
    expect(await told()).toEqual([['server_update', 'repairing', 'retrying']]);
    sqlite.run("DELETE FROM server_update_requests WHERE id='two'");
    asked('three', '99.0.1');
    expect(await told()).toEqual([]);
    sqlite.close();
  });

  it('only exposes bounded stop diagnostics from the latest failure', async () => {
    const { sqlite, read, publication } = harness();
    sqlite.run(`INSERT INTO transcripts (project_id, transcript_id, session_id, machine_id, size,
      first_received_at, last_received_at, token_id, parsed_offset, parse_error, parse_failed_at, parser_version, parser_context)
      VALUES ('proj_1','tx_diagnostic','s1','m1',100,1,1,'t',10,'parse',?,?,?)`,
    [NOW, PARSER_VERSION, JSON.stringify({ mycoParserFailure: { branch: 'no_progress', offset: 10, lineKind: 'private arbitrary value', generation: PARSE_STOP_GENERATION } })]);
    publication();
    const item = (await read()).items.find((item) => item.kind === 'transcripts_stopped');
    expect(item).toMatchObject({ latestDiagnostic: { branch: 'no_progress', offset: 10, lineKind: 'unknown' } });
    sqlite.run('UPDATE transcripts SET parser_context=?', [JSON.stringify({ mycoParserFailure: { branch: 'private arbitrary value', offset: 10, lineKind: 'user', generation: PARSE_STOP_GENERATION } })]);
    publication();
    expect((await read()).items.find((item) => item.kind === 'transcripts_stopped')).not.toHaveProperty('latestDiagnostic');
    sqlite.close();
  });

  describe('members whose names could not be saved', () => {
    const accounts = { mem_machine_2: 'account-2', mem_machine_3: 'account-3' } as const;
    type Member = keyof typeof accounts;
    function naming() {
      const h = harness();
      const refuse = () => h.sqlite.run(`CREATE TRIGGER refuse_names BEFORE UPDATE OF label ON members BEGIN SELECT RAISE(ABORT,'name storage failure'); END`);
      const allow = () => h.sqlite.run('DROP TRIGGER refuse_names');
      for (const [id, account] of Object.entries(accounts)) h.sqlite.run(`UPDATE members SET label = NULL, github_id = ?, role = 'member' WHERE id = ?`, [account, id]);
      const signIn = (id: Member, at = NOW) => withClock(at, () => tryNameMemberFromLogin(h.fixture.db, id, accounts[id], `login-${id.slice(-1)}`, () => 'db'));
      const listed = async () => (await h.read()).items.flatMap((item) => item.kind === 'member_naming_failed' ? item.members.map((m) => [m.memberId, m.failures]) : []);
      return { ...h, refuse, allow, signIn, listed };
    }
    const withClock = async <T,>(at: number, work: () => Promise<T>): Promise<T> => {
      const clock = spyOn(Date, 'now').mockReturnValue(at);
      try { return await work(); } finally { clock.mockRestore(); }
    };
    const quietly = async <T,>(work: () => Promise<T>): Promise<T> => {
      const log = spyOn(console, 'log').mockImplementation(() => {});
      try { return await work(); } finally { log.mockRestore(); }
    };

    it('counts repeats per member and keeps each until that member is named', () => quietly(async () => {
      const { refuse, signIn, listed } = naming();
      refuse();
      await signIn('mem_machine_2', NOW - 3);
      await signIn('mem_machine_2', NOW - 2);
      await signIn('mem_machine_3', NOW - 1);
      expect(await listed()).toEqual([['mem_machine_3', 1], ['mem_machine_2', 2]]);
    }));

    for (const [recovers, remains] of [['mem_machine_3', 'mem_machine_2'], ['mem_machine_2', 'mem_machine_3']] as const) {
      const order = recovers === 'mem_machine_3' ? 'later' : 'earlier';
      const failBoth = async (h: ReturnType<typeof naming>) => { h.refuse(); await h.signIn('mem_machine_2', NOW - 2); await h.signIn('mem_machine_3', NOW - 1); h.allow(); };

      it(`keeps the other member when the ${order} one is revoked`, () => quietly(async () => {
        const h = naming();
        await failBoth(h);
        expect(await revokeMember(h.fixture.db, recovers, 'mem_machine_1', NOW)).toEqual({ ok: true });
        expect((await h.listed()).map(([id]) => id)).toEqual([remains]);
        expect(h.sqlite.query('SELECT member_id FROM member_naming_failures').all()).toEqual([{ member_id: remains }]);
      }));

      it(`keeps the other member when the ${order} one is removed`, () => quietly(async () => {
        const h = naming();
        await failBoth(h);
        h.sqlite.run('PRAGMA foreign_keys = OFF');
        h.sqlite.run('DELETE FROM members WHERE id = ?', [recovers]);
        expect(h.sqlite.query('SELECT member_id FROM member_naming_failures').all()).toEqual([{ member_id: remains }]);
      }));
    }
  });

  it('names a backup older than twice its interval, or none while backups are configured, and says when the producer cannot be read', async () => {
    const { fixture, sqlite, read, kinds } = harness();
    const producer = (stage: string, startedAt: number | null) => ({ recovery: { status: async () => ({ attempt: 1, stage, startedAt, form: 'staging', error: stage === 'failed' ? 'export_failed' : null }) } });
    const overdue = { tone: 'warn', affects: 'database', standing: 'needs_person', step: 'open_backups' } as const;
    // Not configured: nothing is owed.
    expect(await kinds(NOW, producer('idle', null))).toEqual([]);
    sqlite.run(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('backup.auto_interval_hours', '24', 1, 'mem_machine_1')`);
    expect((await read(NOW, producer('idle', null))).items).toEqual([{ kind: 'backup_overdue', key: '[]', ...overdue, lastBackupAt: null, intervalHours: 24 }]);
    expect(await kinds(NOW, producer('complete', NOW - 30 * HOUR))).toEqual([]);
    expect((await read(NOW, producer('complete', NOW - 49 * HOUR))).items).toEqual([{ kind: 'backup_overdue', key: '[]', ...overdue, lastBackupAt: NOW - 49 * HOUR, intervalHours: 24 }]);
    sqlite.run(`INSERT INTO backups (id, key, created_at, size_bytes, counts_json, schema_version, producer) VALUES ('bk_1', 'backups/bk_1', ?, 1, '{}', 57, 'mem_machine_1')`, [NOW - 10 * HOUR]);
    // An export an earlier server stored is no backup.
    expect((await read(NOW, producer('idle', null))).items).toEqual([{ kind: 'backup_overdue', key: '[]', ...overdue, lastBackupAt: null, intervalHours: 24 }]);
    // A failed attempt is told of once, as the failure it is.
    expect((await read(NOW, producer('failed', NOW - HOUR))).items).toEqual([{ kind: 'backup_failed', key: '[]', ...overdue, tone: 'bad', attempt: 1, form: 'staging', startedAt: NOW - HOUR, failure: 'export_failed' }]);
    // Whether backups are on can't be read: the failure still counts, and what is overdue is not known.
    const { store } = failingStatement(fixture.serverEnv.db, 'settings.leafValues');
    expect(await read(NOW, { ...producer('failed', NOW - HOUR), db: store })).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ kind: 'backup_failed' })]), unavailable: expect.arrayContaining([{ kind: 'backup_overdue', affects: 'database' }]) });
    const unreadable = await read(NOW, { recovery: { status: async () => { throw new Error('paused'); } } });
    expect(unreadable).toMatchObject({ items: [], unavailable: [{ kind: 'backup_overdue', affects: 'database' }, { kind: 'backup_failed', affects: 'database' }] });
  });
});
