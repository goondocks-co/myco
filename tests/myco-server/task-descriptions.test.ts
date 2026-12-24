import { machineEntry, setAgents } from './helpers/agents-list.js';
import { MECHANISM_WORDS } from '../helpers/reader-vocabulary';
import { describe, expect, it } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import worker from '@myco-server-worker/index.js';
import { MEMBER_SUB, OWNER_ENV, ownerCookie, seedMemberRoleAccount, settingsRevisionHeaders } from './helpers/owner.js';
import {
  EXTRACTION_TASK,
  PULLED_ONLY_TASKS,
  PLAN_CURATION_TASK,
  RETAINED_TASKS,
  TASK_TOOLS,
  TASK_TIERS,
  TASK_WORDS,
  runTimeoutForTask,
  type RetainedTask,
} from '@myco-server-worker/core/task-catalogue.js';
import { CARD_TASK } from '@goondocks/myco-shared/turn-card';
import { EXTRACTION_RULES } from '@myco-server-worker/core/extraction-rules.js';
import { TURN_CARD_PROMPT } from '@myco-server-worker/core/turn-card-prompt.js';
import { RUN_CLOSE_RULES } from '@myco-server-worker/core/run-postconditions.js';
import { TASK_SCHEDULE } from '@myco-server-worker/core/jobs.js';
import { runAllowlist } from '@myco-server-worker/mcp/run-surface.js';
import { permissionWords } from '@goondocks/myco-shared/call-words';
import { readWindowFor } from '@myco-server-worker/core/read-window.js';
import { DEFAULT_DISPATCH_TIMEOUT_SECONDS } from '@myco-server-worker/core/run-deadline.js';
import { RUNTIME_SERVED_TASKS } from '@myco-server-worker/core/worker-selection.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { buildTaskInput } from '@myco-server-worker/core/task-inputs.js';

import type { TaskDescription } from '@myco-server-worker/read/task-descriptions.js';

async function read(f: ReturnType<typeof sqliteEnv>): Promise<TaskDescription[]> {
  const response = await worker.fetch(new Request('https://s/api/tasks', { headers: { cookie: await ownerCookie(f.db), 'cf-connecting-ip': '1.2.3.4' } }), { ...f.env, ...OWNER_ENV });
  expect(response.status).toBe(200);
  return (await response.json() as { tasks: TaskDescription[] }).tasks;
}

describe('task description registry gates', () => {
  it('registry completeness: every runnable task has a full description', async () => {
    const f = sqliteEnv();
    try {
      const tasks = await read(f);
      expect(tasks.map((task) => task.task).sort()).toEqual([...RETAINED_TASKS].sort());
      for (const task of tasks) {
        expect([task.name, task.description, ...task.triggers, ...task.tools, ...task.done, task.profileNote ?? '', task.tier ?? '', ...task.profiles.flatMap((profile) => [profile.harness, profile.model ?? '', profile.effort ?? '', profile.note ?? ''])].join(' ')).not.toMatch(MECHANISM_WORDS);
        expect(task.name.length).toBeGreaterThan(0);
        expect(task.description.length).toBeGreaterThan(0);
        if (RUNTIME_SERVED_TASKS.includes(task.task)) {
          expect(task).toMatchObject({ tools: [], budget: null, tier: null, profiles: [], promptTemplate: null, standingRules: null });
        } else {
          expect(task.triggers.length).toBeGreaterThan(0);
          expect(task.tools.length).toBeGreaterThan(0);
          expect(task.tools).not.toContain('Call Myco');
          expect(task.budget?.timeoutSeconds).toBeGreaterThan(0);
        }
        expect(task.done.length).toBeGreaterThan(0);
        if (task.startable || Object.hasOwn(TASK_TIERS, task.task)) expect(task.promptTemplate?.trim().length).toBeGreaterThan(0);
      }
    } finally { f.sqlite.close(); }
  });

  it('registry derivation: descriptions use execution constants and effective schedule', async () => {
    const f = sqliteEnv();
    try {
      await settingsWriter(f.db).setLeaf('agent.scheduled_tasks_enabled', true, 'test', 1);
      await settingsWriter(f.db).setLeaf('agent.tasks', { 'extract-curate': { enabled: false, memberRunsPerDay: 7 } }, 'test', 2);
      for (const task of await read(f)) {
        expect(task.name).toBe(TASK_WORDS[task.task as RetainedTask].name);
        expect(task.description).toBe(TASK_WORDS[task.task as RetainedTask].description);
        expect(task.done).toEqual(RUN_CLOSE_RULES[task.task].description);
        expect(task.budget).toEqual(RUNTIME_SERVED_TASKS.includes(task.task) ? null : { timeoutSeconds: runTimeoutForTask(task.task) ?? DEFAULT_DISPATCH_TIMEOUT_SECONDS, readWindow: readWindowFor(task.task) });
        const allow = runAllowlist(TASK_TOOLS[task.task], { dryRun: false });
        expect(task.tools).toEqual(RUNTIME_SERVED_TASKS.includes(task.task) ? [] : [...new Set([...allow].flatMap(([tool, ops]) => [...ops].map((op) => permissionWords(tool, op))))]);
        if (task.task === 'extract-curate') expect(task).toMatchObject({ startable: true, availabilityNote: null, standingRules: EXTRACTION_RULES });
        else if (task.task === CARD_TASK) expect(task).toMatchObject({ startable: false, promptTemplate: TURN_CARD_PROMPT });
        else if (TASK_SCHEDULE[task.task] != null) expect(task.triggers).toContain(`At most ${TASK_SCHEDULE[task.task]!.maxRunsPerDay} runs in a day.`);
      }
    } finally { f.sqlite.close(); }
  });

  it('exact disclosure: templates and standing rules equal the server build for every prompted task', async () => {
    const f = sqliteEnv();
    try {
      f.sqlite.run(`INSERT INTO project_repositories (project_id,url,branch,revision,github_repository_id,github_installation_id,updated_at,updated_by) VALUES ('proj_1',?,?,'test',1296269,41,1,'test')`, ['{{repository.url}}', '{{repository.branch}}']);
      const tasks = await read(f);
      // Learning's prompt names one slice of one session, the card prompt is pulled only, and plan curation's prompt carries
      // the Project's stale plans as its material; none of them is built here.
      for (const task of tasks.filter((task) => task.promptTemplate !== null && task.task !== EXTRACTION_TASK && task.task !== PLAN_CURATION_TASK && !PULLED_ONLY_TASKS.includes(task.task))) {
        const params = task.task === 'title-summary' ? { session_id: '{{session.id}}', mode: 'claim' } : undefined;
        const built = await buildTaskInput(f.serverEnv, task.task, 'proj_1', 1, { params });
        expect(built !== null && !built.unchanged).toBe(true);
        if (built === null || built.unchanged) throw new Error('Missing build');
        expect(task.promptTemplate).toBe(built.input.instruction);
        expect(task.standingRules).toBe(built.input.instructions ?? null);
        const titlingVariantModes = ['owner', 'refresh'];
        for (const [index, variant] of task.templateVariants.entries()) {
          const alternate = await buildTaskInput(f.serverEnv, task.task, 'proj_1', 1, task.task === 'title-summary' ? { params: { session_id: '{{session.id}}', mode: titlingVariantModes[index] } } : { fresh: true });
          if (alternate === null || alternate.unchanged) throw new Error('Missing alternate build');
          expect(variant.prompt).toBe(alternate.input.instruction);
        }
      }
    } finally { f.sqlite.close(); }
  });

  it('Settings tier change: the read API immediately resolves the changed model and effort', async () => {
    const f = sqliteEnv();
    try {
      const env = { ...f.env, ...OWNER_ENV };
      const headers = { cookie: await ownerCookie(f.db), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' };
      const write = async (leaf: string, value: unknown) => {
        const response = await worker.fetch(new Request(`https://s/api/settings/${leaf}`, { method: 'PUT', headers: { ...headers, ...await settingsRevisionHeaders(f.db, `/api/settings/${leaf}`) }, body: JSON.stringify({ value }) }), env);
        expect(response.status).toBe(200);
        expect((await response.json() as { applied: boolean }).applied).toBe(true);
      };
      const read = async () => {
        const response = await worker.fetch(new Request('https://s/api/tasks', { headers }), env);
        expect(response.status).toBe(200);
        return (await response.json() as { tasks: import('@myco-server-worker/read/task-descriptions.js').TaskDescription[] }).tasks.find((task) => task.task === 'extract-curate')!;
      };
      await setAgents(f.db, [{ agent: 'claude-code' }], Date.now());
      expect(await read()).toMatchObject({ tier: 'default', profiles: [{ harness: 'claude-code', model: 'sonnet', effort: 'medium', note: null }] });
      await write('agent.tasks', { 'extract-curate': { reasoningLevel: 'high' } });
      expect(await read()).toMatchObject({ tier: 'high', profiles: [{ harness: 'claude-code', model: 'opus', effort: 'high', note: null }] });
      await setAgents(f.db, [{ agent: 'claude-code', models: { high: 'claude-opus-4-6' } }], Date.now());
      expect(await read()).toMatchObject({ profiles: [{ harness: 'claude-code', model: 'claude-opus-4-6', effort: 'high', note: null }] });
    } finally { f.sqlite.close(); }
  });

  it('resolves task pins, fallback preferences, missing models and malformed tiers visibly', async () => {
    const { descriptionProfile } = await import('@myco-server-worker/read/task-descriptions.js');
    const setting = (values: Record<string, unknown>) => new Map(Object.entries(values).map(([key, value]) => [key, JSON.stringify(value)]));
    const lists = { entries: [machineEntry('codex'), machineEntry('claude-code')], saved: new Map(), chosen: true };
    expect(descriptionProfile('extract-curate', new Map(), { ...lists, entries: lists.entries.slice(0, 1) })).toMatchObject({ tier: 'default', profiles: [expect.objectContaining({ harness: 'codex', model: 'gpt-6.2-sol' })] });
    expect(descriptionProfile('extract-curate', setting({ 'agent.tasks': { 'extract-curate': { harness: 'claude-code', model: 'claude-sonnet-4-6', reasoningLevel: 'high' } } }), lists)).toMatchObject({ tier: 'high', profiles: [expect.objectContaining({ harness: 'claude-code', model: 'claude-sonnet-4-6', effort: 'high' }), expect.objectContaining({ harness: 'codex' })] });
    expect(descriptionProfile('extract-curate', new Map([['agent.tasks', 'broken']]), lists)).toMatchObject({ tier: null, profiles: [] });
  });

  it('read authority: members read every visible project or a named project and inaccessible projects reveal no descriptions', async () => {
    const f = sqliteEnv();
    try {
      seedMemberRoleAccount(f.sqlite);
      const env = { ...f.env, ...OWNER_ENV };
      const headers = { cookie: await ownerCookie(f.db, Date.now(), MEMBER_SUB), 'cf-connecting-ip': '1.2.3.4' };
      for (const [path, status] of [['/api/tasks', 200], ['/api/tasks?project=missing', 404], ['/api/tasks?project=proj_1', 200], ['/api/tasks/names', 200], ['/api/tasks/names?project=missing', 404], ['/api/tasks/names?project=proj_1', 200]] as const) {
        const response = await worker.fetch(new Request(`https://s${path}`, { headers }), env);
        expect(response.status).toBe(status);
        if (status === 200) expect((await response.json() as { tasks: unknown[] }).tasks).toHaveLength(RETAINED_TASKS.length);
      }
    } finally { f.sqlite.close(); }
  });
});
