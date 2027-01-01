import { bindOperatorSql, operatorSnapshotSql, type Identity, renderOperatorSql } from '@goondocks/myco-shared/server-update';
import { expect } from 'bun:test';
import { CURATION_DAILY_LIMIT_LEAF } from '@myco-server-worker/core/settings.js';
import { sha256HexOf } from '@myco-server-worker/hash.js';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { RUN_AUDIT } from '../../helpers/run-audit.ts';
import { offeredHarness } from '../../myco-server/helpers/offered-harness.ts';
import { telemetryBatch, telemetrySpan } from '../../myco-server/helpers/telemetry.ts';
import { promptContext } from '../clients/capture.ts';
import { accountSession, assignRole, browser, client, joinMember, memberView, person, runnerBearer } from '../clients/identity.ts';
import { mcp, owner, putSetting, resetSetting, runTool } from '../clients/requests.ts';
import { askTitle, cancelRun, dispatch, repository } from '../clients/runs.ts';
import { PARITY_OPERATOR } from '../github-fixture.ts';
import { documentsPublished, MEMBER_ID, memberHeadersFor, waitFor, type ParityTarget } from '../harness.ts';
import { revisionHeaders } from '../settings-revision.ts';
import type { Case } from './cases.ts';
import type { Answer } from './compare.ts';
import { addTo, confined, reportRepository, standing, startIn, toolNamed, type PersonaName } from './personas.ts';
import type { Ask, Asked } from './values.ts';
import { agentTest, cardsOf, curationAnswer, inProject, mapOf, offer, posted, register, rootKey, session, set, settledSignIn, STATE_KEY, testsLogins, TITLES_ON_RUNNERS, type Task } from './worlds.ts';

/** What a request needed and was given: the records it names. Each is a name, so a request can be made again with names no Project ever held. */
export type Needed = Record<string, string>;

/** One write: the one request it is, whoever sends it and whichever Project it names. */
export interface Write {
  /** Makes, through routes, what the request acts on in the Project it names. */
  needs?: (asked: Asked) => Promise<Needed>;
  ask: (asked: Asked, needed: Needed) => Ask | Promise<Ask>;
  /** Leaves the Deployment as the walk goes on needing it. */
  undo?: (asked: Asked, needed: Needed, answer: Answer) => Promise<unknown>;
  /** Persons the case admits and this request refuses for what they are, with the code each is told. */
  refuses?: Partial<Record<PersonaName, string>>;
  /** Answers what to do and stores nothing when it succeeds. */
  storesNothing?: true;
  /** Makes a Project for a person, and says nothing of another: what a held address tells them is `heldAddress`. */
  makes?: true;
  /** Counts what it refuses against its sender, so its own write is the one request it is sent in its own Project. */
  counted?: true;
  /** What everyone is told on a Deployment that was set up without what the case works. */
  absent?: RegExp;
}

/** A write as it is written down: one given no request says nothing but its path, which takes the names of what it needed. */
type Writing = Omit<Write, 'ask'> & Partial<Pick<Write, 'ask'>>;

let sent = 0;
/** The Project as the owner's machine names it. */
const in_ = ({ target, project, at }: Asked): ParityTarget => ({ ...inProject(target, project), memberHeaders: (extra = {}) => memberHeadersFor(at.tokens[(sent += 1) % at.tokens.length]!, project, extra) });
/** The Project as the sender's own machine names it. */
const by = (asked: Asked): ParityTarget => ({ ...inProject(asked.target, asked.project), memberHeaders: (extra = {}) => ({ ...asked.persona.bearer!(asked.project, ANY), ...extra }) });
const ANY = { projects: 'one' } as Case;
const project = (asked: Asked): string => `/api/projects/${asked.project}`;
const revised = (asked: Asked, path: string, body: unknown): Promise<Ask> => revisionHeaders(asked.target, path, body).then(headers => ({ headers, body }));
/** A note saved in the Project, for a request that retires, replaces or erases one. */
const note = async (asked: Asked): Promise<string> => String((await mcp(asked.persona.name === 'run' ? in_(asked) : by(asked), toolNamed(asked.persona, 'myco_spores', 'save'), { op: 'save', type: 'gotcha', content: `A note ${crypto.randomUUID()} to act on`, agent_line: 'When a note is acted on, read it again.' })).id);
const noted = async (asked: Asked): Promise<Needed> => ({ sporeId: await note(asked) });
/** A question search should answer, with the note that answers it, for a request that keeps one. */
const asking = async (asked: Asked): Promise<Needed & { sporeId: string; question: string }> => ({ sporeId: await note(asked), question: `What does the walk ${crypto.randomUUID()} hold` });
const kept = async (asked: Asked): Promise<Needed> => {
  const { question, sporeId } = await asking(asked);
  return { id: String((await posted(asked.target, `${project(asked)}/search-check/questions`, { question, answer: { kind: 'spore', id: sporeId } })).id) };
};
/** A session with one prompt, for a request that ends, titles or deletes one. */
async function prompted(asked: Asked, target = in_(asked)): Promise<Needed & { sessionId: string }> {
  const held = await session(target, 'Act on this session', Date.now() - 7_200_000);
  await documentsPublished(target, held.sessionId);
  return held;
}
/** A session the sender's own machine began, for a request that adds to one. */
const begun = (asked: Asked): Promise<Needed> => prompted(asked, by(asked));
/** A plan one session of the sender's handed over, and another that takes it. */
const handedOver = async (asked: Asked): Promise<Needed> => {
  const { sessionId: gave } = await begun(asked);
  const saved = await mcp(by(asked), toolNamed(asked.persona, 'myco_plans', 'save'), { op: 'save', session_id: gave, plan_key: `walk-${crypto.randomUUID()}`, title: 'A plan handed over',
    content: `# Walk\n\n<!-- myco-handoff:start -->\n## Handoff\n- **Source session:** ${gave}\n<!-- myco-handoff:end -->` });
  return { ...await begun(asked), planId: String(saved.id) };
};
/** A plugin nobody added yet, for the list as it is now. */
const pluginToAdd = async (target: ParityTarget) => {
  const id = `walk-${crypto.randomUUID().slice(0, 8)}`;
  return { manifest: JSON.stringify({ format: 1, id, name: id, recognise: { servers: [id] } }), replaces: null, revision: (await owner(target, '/api/plugins')).body.revision as number };
};
/** The same for a person's machine; an access key and a run have no session of their own to name. */
const cited = async (asked: Asked): Promise<Needed> => asked.persona.kinds.includes('member') ? begun(asked) : {};
/** The session a run was assigned, which is the only one it may write from. */
const assigned = ({ persona, held }: Asked) => persona.name === 'run' ? { session_id: held.work!.learnedSession } : {};
const stopped = async ({ target, at }: Asked, { projectId, runId, attemptId }: Needed) =>
  expect((await client(target, '/worker/end', { projectId, runId, attemptId, status: 'failed', error: 'the walk is done with it' }, at.worker.token)).body).toMatchObject({ ended: true });
/** The run `id`, taken by the walk's free runner, which puts aside whatever else the writes before it left in the queue. */
async function taken(asked: Asked, id: string): Promise<Needed> {
  for (let pass = 0; pass < 12; pass += 1) {
    const { run, reason } = await offer(asked.target, asked.at.worker);
    if (run === undefined) throw new Error(`no run was handed over: ${reason}`);
    const held = { projectId: run.projectId, runId: run.id, attemptId: run.attemptId };
    if (run.id === id) return held;
    await stopped(asked, held);
  }
  throw new Error(`run ${id} never came up`);
}
/** A run of the Project that the walk's free runner holds. */
const driven = async (asked: Asked): Promise<Needed> => taken(asked, await askTitle(in_(asked), (await prompted(asked)).sessionId));
const bearer = (asked: Asked, token: string) => ({ ...asked.target.memberHeaders(), authorization: `Bearer ${token}` });
const spared = async ({ persona }: Asked): Promise<Needed> => { const machine = await persona.spare!(); return { ...machine, id: machine.tokenId }; };

/** What a machine's or a runner's sign-in is asked with, once the minute it was begun in is past. */
async function asksToJoin({ target }: Asked, kind: 'device' | 'runner', machineId: string, body: object): Promise<Needed> {
  const { status, body: { user_code, device_code } } = await client(target, `/auth/${kind}/start`, { machineId, machineName: 'walk', os: 'linux', ...body });
  expect(status).toBe(200);
  await settledSignIn(target, machineId);
  return { user_code, device_code };
}
/** A sign-in a machine began, which a browser is asked about. */
const beginning = (asked: Asked): Promise<Needed> => asksToJoin(asked, 'device', `machine_${crypto.randomUUID()}`, {});
/** A runner that asked to join, and the code an administrator approves it by. */
const applying = (asked: Asked, replacing?: Needed): Promise<Needed> => {
  const machineId = `walk-applicant-${crypto.randomUUID().slice(0, 8)}`;
  return asksToJoin(asked, 'runner', machineId, { name: machineId, candidate: runnerBearer(), ...(replacing === undefined ? {} : { name: replacing.name, replace: true, runnerId: replacing.runnerId }) });
};
const runner = async ({ target }: Asked): Promise<Needed> => ({ ...await register(target) });
/** A request that gives back a code, once what a browser does with it first is done. */
const coded = (needs: (asked: Asked) => Promise<Needed>, code: 'user_code' | 'device_code' = 'user_code', first?: string): Write => ({
  needs: async asked => { const held = await needs(asked); if (first !== undefined) await posted(asked.target, first, { user_code: held.user_code }); return held; }, ask: (_, held) => ({ body: { [code]: held[code] } }) });
/** A request a machine or a runner makes of its own sign-in. */
const ofItself = (needs: Write['needs'], body: (needed: Needed) => unknown = () => ({})): Writing => ({ needs, ask: (asked, needed) => ({ headers: bearer(asked, needed.token!), body: body(needed) }) });
const telemetryKey = async ({ target }: Asked): Promise<Needed> => ({ keyId: (await posted(target, '/api/telemetry/keys', { label: 'walk spare' }, 201)).id });
const joined = async ({ target }: Asked): Promise<Needed> => ({ memberId: (await joinMember(target)).id });
let accounts = 830_000_000;
const linked = async ({ target }: Asked): Promise<Needed> => { const sub = String(accounts += 1); return { memberId: (await person(target, sub)).id, sub }; };
const grant = async (asked: Asked): Promise<Needed> => ({ grantId: (await posted(asked.target, `${project(asked)}/grants`, { label: 'walk spare' }, 201)).id });
/** A person whose machine named the Project's repository and was refused, once an administrator is asked about them. */
async function heldPerson({ target, held }: Asked): Promise<Needed> {
  const { id: memberId, token } = await joinMember(target);
  expect((await client(target, '/members/projects/resolve', { rootKey: rootKey(), label: 'held', remote: `https://${held.remote.includes('/') ? held.remote : `github.com/parity/${held.remote}`}` }, token)).body).toMatchObject({ code: 'repository_held' });
  const { body: { items } } = await waitFor(() => owner(target, '/api/signals'), ({ body }) => body.items.some((item: { memberId?: string }) => item.memberId === memberId));
  return { memberId, seen: items.find((item: { memberId?: string }) => item.memberId === memberId).seen };
}
const leaveHeld = ({ memberId, seen }: Needed, projectId: string) => ({ kind: 'person_held', key: JSON.stringify([memberId, projectId]), seen, choice: 'leave' });
/** A repository the sender's own machine reported. */
async function reported({ target, persona }: Asked): Promise<Needed> {
  const { machineId, token } = await persona.spare!();
  return { machineId, token, ...await reportRepository(target, token) };
}
/** An agent the sender's own machine cannot run, which that machine's person is asked about. */
async function agentBroken({ target, persona }: Asked): Promise<Needed> {
  const { machineId, token } = await persona.spare!();
  expect((await client(target, '/members/harnesses/report', { harnesses: [{ id: 'codex', provisioned: true, state: 'binary_missing', action: 'Run myco setup.' }] }, token)).status).toBe(200);
  const { body: { items } } = await browser(target, '/api/signals/mine', persona.session!);
  return { machineId, seen: items.find((item: { machineId?: string }) => item.machineId === machineId).seen };
}
const leaveBroken = ({ machineId, seen }: Needed) => ({ kind: 'harness_needs_repair', key: JSON.stringify([machineId, 'codex']), seen, choice: 'leave' });
const connection = async (asked: Asked): Promise<Needed> => (await owner(asked.target, `${project(asked)}/repository`)).body.repository;
const reconnect = (asked: Asked) => repository(in_(asked), asked.held.remote.replace('github.com/', ''));
const ownership = async ({ target }: Asked): Promise<string> => (await owner(target, '/api/ownership')).body.revision;
/** The Deployment's ownership, given to an administrator and returned to the owner the walk began with, whom only its present owner can name. */
const transferred: Write = {
  needs: async asked => { const held = await linked(asked); expect((await assignRole(asked.target, held.memberId!, 'admin')).status).toBe(200); return held; },
  ask: async (asked, { memberId }) => ({ body: { member_id: memberId, expected_revision: await ownership(asked) } }),
  undo: async (asked, { memberId, sub }) => {
    const back = await browser(asked.target, '/api/ownership/transfer', await accountSession(asked.target, sub!), { member_id: asked.persona.own.memberId, expected_revision: await ownership(asked) });
    expect({ memberId, status: back.status }).toEqual({ memberId, status: 200 });
  },
};
const SWITCH = ({ target }: Asked) => target.name === 'selfhosted' ? { provider: 'ollama', model: 'parity-words-next' } : { provider: 'workers-ai', model: '@cf/baai/bge-large-en-v1.5' };
const switching = async (asked: Asked): Promise<Needed> => {
  const { switch: held } = await posted(asked.target, '/api/embedding/switch', { ...SWITCH(asked), confirm: true });
  expect(held.state).toBe('building');
  return { switchId: held.id };
};
const unswitch = async ({ target }: Asked) => { const held = (await owner(target, '/api/embedding/switch')).body.switch; if (held !== null) await posted(target, `/api/embedding/switch/${held.id}`, {}, 200, 'DELETE'); };
const leaves = async ({ target }: Asked) => (await owner(target, '/api/settings')).body.leaves as Array<{ leaf: string; revision: string; value: unknown }>;
/** The people who run the Deployment and have signed in, for a request that only a Deployment nobody signed in to admits. */
const unlinked = async ({ target }: Asked): Promise<Needed> => {
  // No answer carries an account's number, and it has to be put back exactly.
  const held = await target.sql("SELECT id, github_id AS account FROM members WHERE role = 'admin' AND github_id IS NOT NULL");
  for (const { id } of held) await standing(target, { change: 'account', memberId: String(id), githubId: null });
  return Object.fromEntries(held.map(({ id, account }) => [String(id), String(account)]));
};
const relinked = async ({ target }: Asked, held: Needed) => { for (const [memberId, githubId] of Object.entries(held)) await standing(target, { change: 'account', memberId, githubId }); };
const embeddingRun = ({ target, project: projectId }: Asked): Promise<Needed> => posted(target, '/__parity/dispatched', { projectId, task: 'embedding-reconcile' });
const claimOf = ({ runId }: Needed) => ({ id: runId, agentId: 'myco-agent', task: 'embedding-reconcile', captureDriven: true, harness: 'myco', provider: 'ollama', model: null });
const claimed = async (asked: Asked): Promise<Needed> => {
  const run = await embeddingRun(asked);
  expect((await browser(asked.target, '/runs/claim', bearer(asked, run.token!), claimOf(run))).body).toMatchObject({ claimed: true });
  return run;
};
/** What a run's own tool is asked first, and what of its answer the write has to say back. */
const told = (task: Task, tool: string, args: Record<string, unknown>, ...back: string[]) => async (asked: Asked): Promise<Needed> => {
  const answer = await runTool(in_(asked), asked.held.work!.runs[task], tool, args);
  return Object.fromEntries(back.map(name => [name, String(answer[name])]));
};
const cancelled = (asked: Asked, _: Needed, answer: Answer) => cancelRun(in_(asked), (answer.pages[0] as { runId: string }).runId);
const step = (attemptId: string) => ({ attemptId, page: 0, pages: 1, total: 1, overflow: 0, unrecognized: { total: 0, shapes: {} }, steps: [{ seq: 0, callId: null, kind: 'command', tool: 'Bash', target: 'ls', outcome: 'ok', exitCode: 0, startedAt: 1, endedAt: 2 }] });
const NO_RECOVERY = /this server cannot make automatic backups|recovery_configuration_unavailable/, LIMIT = 'agent.limits.task_runs_per_hour';
const reason = 'The walk is done with it.', LINE = 'When a walk writes, say what it wrote.';

/** Routes and operations that make the same request, each with what it needs. */
const update = { channel: 'stable', release: '2.0.1' };
async function bindOperator({ target, now }: Asked, machineId = 'operator', memberId = MEMBER_ID, fingerprint = 'binding'): Promise<Needed> {
  const [prior] = await target.sql(renderOperatorSql(operatorSnapshotSql())) as Identity[];
  await target.sql(renderOperatorSql(bindOperatorSql({ machineId, memberId, fingerprint, servingVersion: '2.0.0', servingRelease: '2.0.0' },
    now, prior?.generation ? prior : null)));
  return {};
}

const alike = (names: readonly string[], write: Writing = {}): Record<string, Writing> => Object.fromEntries(names.map(name => [name, write]));

const GIVEN: Record<string, Writing> = {
  ...alike(['POST /v1/logs', 'POST /v1/metrics', 'POST /api/wake', 'POST /auth/logout',
    'POST /api/github-app/connect', 'POST /api/projects/{projectId}/release-provenance/check']),
  ...alike(['POST /api/recovery/exports', 'POST /api/recovery/exports/forget-unsettled'], { absent: NO_RECOVERY }),
  ...alike(['POST /api/telemetry/keys/{keyId}/revoke', 'POST /api/telemetry/keys/{keyId}/rotate'], { needs: telemetryKey }),
  ...alike(['POST /api/runners/{runnerId}/pause', 'POST /api/runners/{runnerId}/remove'], { needs: runner }),
  'POST /api/projects/{projectId}/sessions/{sessionId}/end': { needs: prompted },
  'POST /api/projects/{projectId}/sessions/{sessionId}/tombstone': { needs: begun },
  'POST /api/projects/{projectId}/own-sessions/deletion': { needs: begun, ask: (_, { sessionId }) => ({ body: { sessionIds: [sessionId] } }) },
  ...alike(['POST /api/members/{memberId}/revoke', 'POST /api/members/{memberId}/link-github'], { needs: joined }),
  ...alike(['PUT /members/projects/{projectId}/members/{memberId}', 'PUT /api/projects/{projectId}/members/{memberId}'], { needs: linked }),
  'DELETE /api/projects/{projectId}/members/{memberId}': {
    needs: async asked => { const { memberId } = await linked(asked); await addTo(asked.target, memberId!, asked.project); return { memberId: memberId!, startRevision: String(await startIn(asked.target, memberId!, asked.project)) }; },
    ask: (_, { startRevision, ...path }) => ({ path, body: { startRevision: Number(startRevision) } }) },
  'DELETE /api/projects/{projectId}/membership': {
    needs: async ({ target, persona, project }) => ({ startRevision: String(await startIn(target, persona.own.memberId, project)) }),
    ask: (_, { startRevision }) => ({ body: { startRevision: Number(startRevision) } }),
    undo: ({ target, persona, project }) => addTo(target, persona.own.memberId, project) },
  'POST /api/signals/decisions': { needs: heldPerson, ask: ({ project: projectId }, held) => ({ query: { project: projectId }, body: leaveHeld(held, projectId) }) },
  'POST /api/signals/decisions/{id}/undo': { needs: async asked => {
    const held = await heldPerson(asked);
    return { id: String((await posted(asked.target, `/api/signals/decisions?project=${asked.project}`, leaveHeld(held, asked.project))).id) };
  }, ask: ({ project: projectId }, path) => ({ path, query: { project: projectId } }) },
  ...alike(['POST /api/projects/{projectId}/grants/{grantId}/rotate', 'POST /api/projects/{projectId}/grants/{grantId}/revoke'], { needs: grant }),
  ...alike(['POST /api/uncaptured/{machineId}/{rootKey}/dismiss', 'POST /api/uncaptured/{machineId}/{rootKey}/restore'], { needs: reported }),
  ...alike(['POST /api/credentials/{id}/revoke', 'POST /api/machines/{machineId}/stop'], { needs: spared }),
  ...alike(['POST /tokens/refresh', 'POST /members/credential/revoke'], ofItself(spared)),
  ...alike(['POST /api/device/preview', 'POST /api/device/approve', 'POST /api/device/deny'], coded(beginning)),
  ...alike(['POST /members/ownership/transfer', 'POST /api/ownership/transfer'], transferred),
  ...alike(['POST /members/ownership', 'POST /api/ownership'], { ask: async asked => ({ body: { ownerMemberId: MEMBER_ID, revision: await ownership(asked) } }) }),
  ...alike(['POST /members/raw-claims', 'POST /api/raw-claims'], { ask: async ({ target }) => ({ body: { revision: (await owner(target, '/api/raw-claims')).body.revision } }) }),
  ...alike(['POST /members/roles', 'POST /api/members/{memberId}/role'], { needs: linked, ask: async ({ target }, { memberId }) => ({ path: { memberId }, body: { member_id: memberId, role: 'admin', expected_revision: (await memberView(target, memberId!))?.roleRevision ?? '0' } }) }),
  ...alike(['PUT /api/secrets/{name}'], { ask: () => ({ body: { value: 'fixture-value' } }) }),

  'POST /v1/traces': { ask: ({ held, now }) => ({ body: telemetryBatch([telemetrySpan(9, { trace: crypto.getRandomValues(new Uint32Array(1))[0]!, at: now, conversation: held.sessions[0]! })]) }) },
  'POST /api/telemetry/keys': { ask: () => ({ body: { label: 'walk again' } }) },
  'DELETE /api/telemetry/keys/{keyId}': { needs: async asked => { const key = await telemetryKey(asked); await posted(asked.target, `/api/telemetry/keys/${key.keyId}/revoke`); return key; } },

  'POST /auth/device/start': { ask: () => ({ body: { machineId: `machine_${crypto.randomUUID()}`, machineName: 'walk', os: 'linux' } }) },
  'POST /auth/device/poll': coded(beginning, 'device_code', '/api/device/approve'),
  'POST /api/device/approve-runner': coded(applying),
  'POST /auth/runner/start': { ask: () => { const name = `walk-${crypto.randomUUID().slice(0, 8)}`; return { body: { name, machineId: name, machineName: name, os: 'linux', candidate: runnerBearer() } }; } },
  'POST /auth/runner/poll': coded(applying, 'device_code', '/api/device/approve-runner'),
  'POST /runners/contact': ofItself(runner),
  'POST /runners/rotate': ofItself(runner, () => ({ candidate: runnerBearer() })),
  'POST /members/server-updates/automatic': {
    needs: async asked => {
      const { target, persona } = asked;
      const proof = crypto.randomUUID();
      const [held] = await target.sql("SELECT revision FROM setting_revisions WHERE scope='' AND leaf='server.update.automatic'") as Array<{ revision: number }>;
      const revision = held?.revision ?? 0;
      const fingerprint = await sha256HexOf(new TextEncoder().encode(JSON.stringify([proof, revision])));
      await bindOperator(asked, persona.own.machineId, persona.own.memberId, fingerprint);
      return { proof, revision: String(revision) };
    },
    ask: (_, { proof, revision }) => ({ body: { proof, revision: Number(revision) } }),
    undo: ({ target }) => resetSetting(target, 'server.update.automatic'),
    refuses: { member: 'not_admin', 'bound credential': 'not_admin' },
  },
  'POST /members/capture-folders': { ask: () => ({ body: { folders: ['~/walk'] } }), refuses: { 'bound credential': 'not_admin' } },
  'POST /api/server/update': { needs: asked => bindOperator(asked), ask: () => ({ body: update }),
    undo: ({ target }, _, answer) => posted(target, '/api/server/update/cancel', answer.pages[0]) },
  'POST /api/server/update/cancel': { needs: async asked => {
    await bindOperator(asked);
    return { id: (await browser(asked.target, '/api/server/update', asked.target.ownerHeaders(), update)).body.id };
  }, ask: (_, { id }) => ({ body: { id } }) },
  'POST /api/server/update/look': { needs: asked => bindOperator(asked), ask: () => ({ body: {} }) },
  'POST /api/decisions/compare': { ask: () => ({ body: { provider: 'jev' } }) },
  'PUT /api/plugins': { ask: async ({ target }) => ({ body: await pluginToAdd(target) }) },
  'DELETE /api/plugins/{pluginId}': {
    needs: async ({ target }) => {
      const { body: { id } } = await owner(target, '/api/plugins', { method: 'PUT', body: JSON.stringify(await pluginToAdd(target)) });
      return { pluginId: id, revision: String((await owner(target, '/api/plugins')).body.revision) };
    },
    ask: (_, { pluginId, revision }) => ({ path: { pluginId }, query: { revision } }),
  },
  'PUT /api/decisions/{decisionId}/answer': {
    needs: async ({ target, project, now }) => {
      const decisionId = crypto.randomUUID();
      await target.sql(`INSERT INTO decision_records(project_id,id,decided_at,decision_use,provider,model,question,items,acted) VALUES('${project}','${decisionId}',${now},'search_order','jev','jev','walk','[]',0)`);
      return { decisionId };
    },
    ask: (_, { decisionId }) => ({ path: { decisionId }, body: { verdict: 'right' } }),
  },
  'POST /api/agents/tests': {
    needs: async asked => { const held = await runner(asked); await testsLogins(asked.target, held.token!); return held; },
    ask: (_, { runnerId }) => ({ body: agentTest(runnerId!) }),
  },
  'DELETE /api/agents/tests/{testId}': { needs: async asked => {
    const { token, runnerId } = await runner(asked);
    await testsLogins(asked.target, token!);
    return { testId: String((await posted(asked.target, '/api/agents/tests', agentTest(runnerId!))).id) };
  } },
  // The list as it stands, saved again.
  'PUT /api/agents': { ask: async ({ target }) => {
    const { revision, entries } = (await owner(target, '/api/agents')).body as { revision: number; entries: Array<{ id: string; agent: string }> };
    return { body: { revision, entries: entries.map(({ id, agent }) => ({ id, agent })) } };
  } },
  'POST /api/runners/{runnerId}/update': { needs: async asked => {
    const held = await runner(asked), heard = await client(asked.target, '/runners/contact', { update: { observedOrder: 1, channel: 'alpha', currentVersion: '2.0.0-alpha.2', latestVersion: '2.0.0-alpha.3', lastCheckAt: asked.now } }, held.token);
    expect(heard.body).toMatchObject({ persisted: true });
    return held;
  } },
  'POST /api/runners/{runnerId}/rename': { needs: runner, ask: (_, path) => ({ path, body: { name: `walk-renamed-${crypto.randomUUID().slice(0, 8)}` } }) },
  'POST /api/runners/{runnerId}/recredential': { needs: async asked => { const held = await runner(asked); return { ...held, ...await applying(asked, held) }; }, ask: (_, path) => ({ path, body: { user_code: path.user_code } }) },
  'POST /api/runners/{runnerId}/resume': { needs: async asked => { const held = await runner(asked); await posted(asked.target, `/api/runners/${held.runnerId}/pause`); return held; } },

  'POST /api/projects/{projectId}/runs/{runId}/cancel': { needs: async ({ target, persona, project: projectId }) => { const asking = await browser(target, '/api/harness/dispatch', persona.session!, { task: 'vault-seed', projectId }); expect(asking.status).toBe(200); return { runId: asking.body.runId }; } },
  'POST /api/harness/dispatch': { ask: asked => ({ body: { task: 'vault-seed', projectId: asked.project } }), undo: cancelled },
  'PATCH /api/storage-cleanup': { ask: () => ({ body: { paused: true } }), undo: ({ target }) => owner(target, '/api/storage-cleanup', { method: 'PATCH', body: JSON.stringify({ paused: false }) }) },
  'POST /api/maintenance/{check}/run': { ask: () => ({ path: { check: 'optimize' }, body: {} }) },
  'PUT /api/titling-backfill': { ask: asked => revised(asked, '/api/titling-backfill', { enabled: true }), undo: ({ target }) => putSetting(target, 'agent.tasks', { 'vault-seed': { harness: 'codex' } }) },
  'POST /api/transcripts/reread': { ask: ({ held, project }) => ({ body: { projectId: project, sessionId: held.transcriptSession } }) },

  'POST /events': { needs: begun, ask: ({ now }, { sessionId }) => ({ body: { eventId: crypto.randomUUID(), sessionId, kind: 'prompt', createdAt: now, channel: 'cli', producer: { adapter: 'claude-code', version: '1' }, payload: { promptId: crypto.randomUUID(), text: 'One more question', origin: 'user' } } }) },
  'POST /blobs/{sha256}': { ask: async () => { const bytes = new TextEncoder().encode(`a blob ${crypto.randomUUID()}`); return { path: { sha256: await sha256HexOf(bytes) }, bytes, headers: { 'content-type': 'text/plain', 'content-length': String(bytes.byteLength) } }; } },
  'POST /import/plan': { storesNothing: true, ask: ({ held, now }) => ({ body: { windowDays: 3650, sessions: [held.importedSession, held.sessions[0]], candidates: [{ sessionId: held.sessions[0], transcriptId: `tx_${'e'.repeat(32)}`, agent: 'claude-code', sizeBytes: 10, modifiedAt: now, headHash: null }] } }) },
  'POST /runs/claim': ofItself(embeddingRun, claimOf),
  'POST /runs/update': ofItself(claimed, ({ runId }) => ({ runId, update: { tokens_used: 7 } })),
  'POST /runs/report': ofItself(claimed, ({ runId }) => ({ runId, agentId: 'myco-agent', action: 'embedding', summary: 'Embedded a step', audit: RUN_AUDIT })),
  'POST /runs/embedding-step': ofItself(claimed, ({ runId }) => ({ runId })),
  'POST /spores/save': { ask: () => ({ body: { id: crypto.randomUUID(), agentId: 'user', observationType: 'gotcha', content: 'Kept by a machine', agentLine: LINE } }) },
  'POST /spores/resolve': { needs: noted, ask: (_, { sporeId }) => ({ body: { eventId: crypto.randomUUID(), agentId: 'user', sporeId, action: 'obsolete', status: 'obsolete', reason, createdAt: 1_000 } }) },
  'POST /context/discard': {
    // It names the Project's own word: a question that names none is near its notes or not by the letters of this run's ids.
    needs: async asked => { const sessionId = crypto.randomUUID(); return { sessionId, receiptId: (await promptContext(by(asked), sessionId, crypto.randomUUID(), `What does the ${asked.held.word} queue wait for when delivery stalls?`)).receiptId }; },
    ask: (_, { sessionId, receiptId }) => ({ body: { sessionId, receiptId } }),
  },
  'POST /worker/claim': {
    needs: async asked => ({ runId: await askTitle(in_(asked), (await prompted(asked)).sessionId) }), ask: () => ({ body: { harnesses: [offeredHarness('claude-code')], capabilities: [...WORKER_CAPABILITIES] } }),
    undo: (asked, _, answer) => { const { run: { projectId, id, attemptId } } = answer.pages[0] as { run: { id: string; attemptId: string; projectId: string } }; return stopped(asked, { projectId, runId: id, attemptId }); },
  },
  'POST /worker/agent-tests/{testId}': { ask: () => ({ body: { done: [], state: 'running' } }) },
  'POST /worker/lease': { needs: driven, ask: (_, body) => ({ body }), undo: stopped },
  'POST /worker/end': { needs: driven, ask: (_, run) => ({ body: { ...run, status: 'failed', error: reason } }) },
  'POST /worker/hand-back': { needs: driven, ask: (_, { attemptId }) => ({ body: { attemptId } }), undo: (asked, { runId }) => cancelRun(in_(asked), runId!) },
  'POST /worker/steps': { needs: driven, ask: (_, run) => ({ body: { ...run, ...step(run.attemptId!) } }), undo: stopped },
  'POST /worker/repository': {
    needs: async asked => { const { url, branch } = await connection(asked); return { ...await taken(asked, (await dispatch(in_(asked), 'canopy-map')).runId), url: url!, branch: branch! }; },
    ask: (_, run) => ({ body: { ...run, commit: 'd'.repeat(40) } }), undo: stopped,
  },
  'POST /worker/models': { ask: ({ now }) => ({ body: { catalog: { observedOrder: 1, harness: 'opencode', source: { kind: 'command', command: 'opencode models' }, signIn: 'worker-login', fetchedAt: now, models: [{ id: 'openai/gpt-6', label: 'GPT-6', provider: 'openai' }] } } }) },
  'POST /mcp': { ask: () => ({ body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }) },

  'POST /members/invitation': { needs: ({ target }) => posted(target, '/api/enrollment', { role: 'member' }, 201), ask: (_, { key }) => ({ body: { key } }) },
  'POST /members/join': {
    needs: async ({ target }) => { const { key } = await posted(target, '/api/enrollment', { role: 'member' }, 201); return { key, accepted: (await posted(target, '/members/invitation', { key }, 200)).accept }; },
    ask: (_, held) => ({ body: { ...held, machineId: `machine_${crypto.randomUUID()}` } }),
  },
  'POST /members/link-github': { needs: unlinked, undo: relinked, refuses: { member: 'link_requires_admin', 'bound credential': 'link_requires_admin' } },
  'POST /members/projects': { makes: true, ask: () => ({ body: { name: `made-${crypto.randomUUID()}` } }), refuses: { 'bound credential': 'not_admin' } },
  // A confined persona names the address of the Project it is about, which joins its own and no other. Anyone else meets a repository no Project holds.
  'POST /members/projects/resolve': { makes: true, ask: ({ persona, held }) => ({ body: { rootKey: rootKey(), label: `met-${crypto.randomUUID()}`,
    remote: `https://${!confined(persona) ? `github.com/parity/${crypto.randomUUID()}` : held.remote.includes('/') ? held.remote : `github.com/parity/${held.remote}`}` } }) },
  'POST /members/uncaptured': { ask: () => ({ body: { rootKey: rootKey(), label: 'scratch', reason: 'no_remote' } }) },
  'POST /members/uncaptured/state': ofItself(reported, ({ rootKey }) => ({ rootKey, state: 'withdrawn' })),
  'POST /members/harnesses/report': { ask: ({ now }) => ({ body: { harnesses: [{ id: 'cursor', provisioned: true, state: 'ready', ranAt: now }] } }) },
  'POST /api/placement/dismiss': { needs: async ({ target }) => { await standing(target, { change: 'place' }); return {}; }, ask: async ({ target }) => ({ body: { generation: (await owner(target, '/api/placement')).body.generation } }) },
  'POST /auth/link': {
    needs: async ({ target }) => ({ key: (await posted(target, `/api/members/${(await joinMember(target)).id}/link-github`, {}, 201)).key, sub: String(accounts += 1) }),
    ask: async ({ target }, { key, sub }) => ({ headers: await accountSession(target, sub!), body: { key, confirm: true } }),
  },

  'POST /api/projects': { makes: true, ask: () => ({ body: { name: `made-${crypto.randomUUID()}` } }) },
  'POST /api/projects/{projectId}/archive': { undo: asked => posted(asked.target, `${project(asked)}/unarchive`) },
  'POST /api/projects/{projectId}/unarchive': { needs: async asked => { await posted(asked.target, `${project(asked)}/archive`); return {}; } },
  'DELETE /api/projects/{projectId}': { needs: async ({ target }) => {
    const { projectId } = await posted(target, '/api/projects', { name: `emptied-${crypto.randomUUID()}` }, 201);
    await posted(target, `/api/projects/${projectId}/archive`);
    return { projectId };
  } },
  'PATCH /api/members/{memberId}': { needs: joined, ask: () => ({ body: { name: 'Walk Renamed' } }) },
  'PATCH /api/projects/{projectId}': { ask: () => ({ body: { name: `renamed-${crypto.randomUUID()}` } }) },
  'POST /api/projects/{projectId}/sessions/{sessionId}/plans/{planKey}/status': { ask: ({ held, persona }) => ({ path: { planKey: held.plans[1]!, sessionId: held.sessions[1]! }, body: { status: persona.name === 'owner' ? 'completed' : persona.name === 'administrator' ? 'in_progress' : persona.name === 'member' ? 'abandoned' : 'active' } }) },
  'POST /api/projects/{projectId}/sessions/{sessionId}/title': { needs: prompted, undo: cancelled },
  'POST /api/enrollment': { ask: () => ({ body: { role: 'member' } }) },
  'POST /api/enrollment/{id}/revoke': { needs: async ({ target }) => ({ id: (await posted(target, '/api/enrollment', { role: 'member' }, 201)).id }) },
  'POST /api/projects/{projectId}/grants': { ask: () => ({ body: { label: 'walk again' } }) },
  'PUT /api/agents/{agentId}': { ask: () => ({ body: { name: 'Walk agent' } }) },
  'POST /api/projects/{projectId}/curation/{unitId}/undo': { needs: async asked => {
    const [from, into] = [await note(asked), await note(asked)];
    expect(await mcp(in_(asked), 'myco_spores', { op: 'consolidate', id: from, new_spore_id: into, reason })).toMatchObject({ status: 'consolidated' });
    return { unitId: String((await owner(asked.target, `${project(asked)}/spores/${from}/curation`)).body.curation.unit.id) };
  } },
  'POST /api/projects/{projectId}/spores/{sporeId}/retire': { needs: noted, ask: (_, path) => ({ path, body: { revision: 0, reason } }) },
  'POST /api/projects/{projectId}/spores/{sporeId}/restore': { needs: async asked => { const held = await noted(asked); await posted(asked.target, `${project(asked)}/spores/${held.sporeId}/retire`, { revision: 0, reason }); return held; }, ask: (_, path) => ({ path, body: { revision: 1 } }) },
  'POST /api/projects/{projectId}/spores/{sporeId}/erase': { needs: noted, ask: (_, path) => ({ path, body: { revision: 0 } }) },
  'POST /api/projects/{projectId}/search-check': { needs: kept },
  'POST /api/projects/{projectId}/search-check/questions': { needs: asking, ask: (_, { question, sporeId }) => ({ body: { question, answer: { kind: 'spore', id: sporeId } } }) },
  'DELETE /api/projects/{projectId}/search-check/questions/{id}': { needs: kept },

  'POST /api/github-app/accounts': { ask: () => ({ body: { installationId: PARITY_OPERATOR.installationId } }) },
  'DELETE /api/github-app/accounts/{accountId}': { undo: ({ target }) => posted(target, '/api/github-app/accounts', { installationId: PARITY_OPERATOR.installationId }) },

  'PUT /api/settings/{leaf}': { ask: async asked => ({ path: { leaf: CURATION_DAILY_LIMIT_LEAF }, ...await revised(asked, `/api/settings/${CURATION_DAILY_LIMIT_LEAF}`, { value: 20, project_id: asked.project }) }) },
  'POST /api/settings/agent.tasks/repair': { ask: asked => revised(asked, '/api/settings/agent.tasks/repair', {}) },
  'PATCH /api/settings/agent.tasks': { ask: asked => revised(asked, '/api/settings/agent.tasks', { task: 'title-summary', tier: 'high' }) },
  'PUT /api/embedding': { ask: async asked => {
    const held = await leaves(asked), valueOf = (name: string) => held.find(({ leaf }) => leaf === `embedding.${name}`)?.value ?? undefined;
    return revised(asked, '/api/embedding', { provider: valueOf('provider'), model: valueOf('model'), endpoint: valueOf('base_url') });
  } },
  'PUT /api/quick-jobs/answerer': { ask: async asked => {
    const held = await leaves(asked);
    return { body: { provider: null }, headers: { 'if-match': JSON.stringify(Object.fromEntries(['single_turn.provider', 'single_turn.base_url', 'single_turn.model'].map(name => [name, Number(held.find(row => row.leaf === name)?.revision ?? 0)]))) } };
  }, undo: ({ target }) => set(target, TITLES_ON_RUNNERS) },
  'POST /api/embedding/switch': { ask: asked => ({ body: { ...SWITCH(asked), confirm: true } }), undo: unswitch },
  'POST /api/embedding/switch/estimate': { ask: asked => ({ body: SWITCH(asked) }) },
  'DELETE /api/embedding/switch/{switchId}': { needs: switching },
  'POST /api/embedding/switch/{switchId}/resume': { needs: async asked => { const held = await switching(asked); await standing(asked.target, { change: 'pauseSwitch', switchId: held.switchId! }); return held; }, undo: unswitch },
  'DELETE /api/settings/{leaf}': { needs: async ({ target }) => { await set(target, { [LIMIT]: 500 }); return {}; }, ask: async ({ target }) => ({ path: { leaf: LIMIT }, headers: await revisionHeaders(target, `/api/settings/${LIMIT}`) }), undo: ({ target }) => resetSetting(target, LIMIT) },
  'DELETE /api/secrets/{name}': { needs: async ({ target }) => { await posted(target, '/api/secrets/openai', { value: 'fixture-value' }, 200, 'PUT'); return {}; } },

  'POST /api/projects/{projectId}/repository/remote': { needs: async asked => { await posted(asked.target, `${project(asked)}/repository`, { revision: (await connection(asked)).revision }, 200, 'DELETE'); return {}; }, undo: reconnect },
  'PUT /api/projects/{projectId}/repository': { needs: async asked => ({ ...await connection(asked) }), ask: (_, { repositoryId, branch, revision }) => ({ body: { installationId: PARITY_OPERATOR.installationId, repositoryId: Number(repositoryId), branch, revision } }) },
  'DELETE /api/projects/{projectId}/repository': { needs: async asked => ({ revision: String((await connection(asked)).revision) }), ask: (_, { revision }) => ({ body: { revision } }), undo: reconnect },
  'PUT /api/projects/{projectId}/release-provenance': { ask: async asked => ({ body: { revision: (await owner(asked.target, `${project(asked)}/release-provenance`)).body.releaseProvenance?.revision ?? null, enabled: true, productionRefs: ['refs/tags/a/v*'], integrationRefs: ['origin/main'], packageMap: [], includeUnknown: true, maxLookups: 20 } }) },
  'PUT /api/projects/{projectId}/capabilities/{capability}': { ask: asked => revised(asked, `${project(asked)}/capabilities/canopy`, { enabled: true }) },

  'POST /api/machines/{machineId}/signals/decisions': { needs: agentBroken, ask: (_, broken) => ({ path: broken, body: leaveBroken(broken) }) },
  'POST /api/machines/{machineId}/signals/decisions/{id}/undo': { needs: async asked => {
    const broken = await agentBroken(asked), { machineId } = broken;
    const left = await browser(asked.target, `/api/machines/${machineId}/signals/decisions`, asked.persona.session!, leaveBroken(broken));
    expect(left.status).toBe(200);
    return { machineId: machineId!, id: String(left.body.id) };
  } },
  'PATCH /api/machines/{machineId}': { ask: () => ({ body: { label: 'walk renamed' } }) },
  'PUT /api/machines/{machineId}/settings/{leaf}': { ask: () => ({ path: { leaf: 'capture.plan_dirs' }, body: { value: ['~/walk'] } }) },
  'POST /api/uncaptured/{machineId}/{rootKey}/connect': { needs: reported, ask: (asked, path) => ({ path, body: { projectId: asked.project } }) },

  'myco_plans save': { needs: begun, ask: (_, { sessionId, promptId }) => ({ args: { session_id: sessionId, prompt_id: promptId, tags: ['walk'], plan_key: `walk-${crypto.randomUUID()}`, title: 'A walked plan', content: '# Walk\n\n- [ ] write', status: 'active' } }) },
  'myco_plans receive': { needs: handedOver, ask: (_, { sessionId, planId }) => ({ args: { session_id: sessionId, id: planId } }) },
  'myco_spores save': { needs: cited, ask: (asked, { sessionId, promptId }) => ({ args: { ...(sessionId === undefined ? {} : { session_id: sessionId, prompt_id: promptId }), ...assigned(asked), tags: ['walk'], type: 'gotcha', content: `Saved by a walk ${crypto.randomUUID()}`, agent_line: LINE } }) },
  'myco_spores supersede': { needs: async asked => ({ old: await note(asked), next: await note(asked) }), ask: (asked, { old, next }) => ({ args: { ...assigned(asked), old_spore_id: old, new_spore_id: next, expect_revision: 0, reason } }) },
  'myco_spores consolidate': { needs: async asked => ({ one: await note(asked), two: await note(asked) }), ask: (asked, { one, two }) => ({ args: { ...assigned(asked), source_spore_ids: [{ id: one, revision: 0 }, { id: two, revision: 0 }], consolidated_content: 'Two notes as one.', agent_line: LINE, observation_type: 'gotcha', reason } }) },
  'myco_spores obsolete': { needs: noted, ask: (asked, { sporeId }) => ({ args: { ...assigned(asked), id: sporeId, expect_revision: 0, expect_status: 'active', provenance_kind: 'commit', provenance_ref: 'abcdef1', reason } }) },
  'myco_spores erase': { needs: noted, ask: (_, { sporeId }) => ({ args: { id: sporeId, expect_revision: 0 } }) },
  'myco_spores retrieval_check_now': { needs: kept, ask: () => ({ args: {} }) },
  'myco_spores retrieval_question_add': { needs: asked => asking(asked), ask: (_, { question, sporeId }) => ({ args: { question, answer_type: 'spore', answer_id: sporeId } }) },
  'myco_spores retrieval_question_remove': { needs: kept, ask: (_, { id }) => ({ args: { question_id: id } }) },
  'myco_outcomes report': { needs: begun, ask: (_, { sessionId }) => ({ args: { session_id: sessionId, kind: 'tag', artifact_id: `v-${crypto.randomUUID()}`, url: 'https://example.test/tag' } }) },
  'myco_run state_set': { needs: told('extract-curate', 'myco_run', { op: 'state_get', key: STATE_KEY }, 'version'), ask: (_, { version }) => ({ args: { key: STATE_KEY, value: 'walked', version } }) },
  'myco_run_sessions title': { needs: told('title-summary', 'myco_run_sessions', { op: 'material' }), ask: () => ({ args: { title: 'A walked title', summary: 'A walked summary.' } }) },
  'myco_run_map write': { ask: () => ({ args: { artifact: mapOf('walked') } }) },
  'myco_run_curation answer': { counted: true, ask: ({ held }) => ({ args: curationAnswer(held.work!.group) }) },
  'myco_run_plans resolve': { ask: ({ held }) => ({ args: { plan_id: held.work!.stalePlan, decision: 'open', evidence: ['progress'], superseded_by: held.plans[1], note: reason } }) },
  'myco_run_cards write': { needs: told('turn-cards', 'myco_run_cards', { op: 'material' }, 'revision'), ask: ({ held }, { revision }) => ({ args: { revision, cards: cardsOf(held.work!.cardTurn, 'walked') } }) },
  'myco_run_learning complete': { ask: () => ({ args: { handoff: 'Nothing is left to learn.' } }) },
  'myco_run report': { ask: () => ({ args: { action: 'extract', summary: 'Extracted the cards.', details: JSON.stringify({ cards: 1 }), audit: RUN_AUDIT } }) },
};
/** Every write, by its route or operation. A case that is not here fails by that name. */
export const WRITES: Record<string, Write> = Object.fromEntries(Object.entries(GIVEN).map(([name, write]) => [name, { ask: (_, needed) => ({ path: needed, body: {} }), ...write }]));

/** A run's own tools first, since they act on what the Project was when the run was given it; its report and a browser's sign-out end what comes before them. */
export const inOrder = (cases: readonly Case[]): Case[] => {
  const place = ({ name, tool }: Case): number => name === 'POST /auth/logout' ? 4 : name === 'myco_run report' ? 2 : tool === undefined ? 3 : tool.surface === 'run' ? 1 : 0;
  return [...cases].sort((left, right) => place(left) - place(right));
};
