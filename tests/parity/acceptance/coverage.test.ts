import { describe, expect, it } from 'bun:test';
import { TOOL_DEFINITIONS } from '@myco-server-worker/mcp/definitions.js';
import { RUN_DEFINITIONS } from '@myco-server-worker/mcp/run-definitions.js';
import type { ParityTarget } from '../harness.ts';
import { CASES, unserved, type Case } from './cases.ts';
import type { Persona } from './personas.ts';
import { NOT_ASKED, ROUTE_ASKS, TOOL_ASKS, type Ask, type Asked } from './values.ts';
import { pathOf, readsOf } from './walk.ts';
import { WRITES, type Needed } from './writes.ts';

/** Names alone: what a request is made of, with no Deployment to send it to. */
const ids = (name: string): string[] => Array.from({ length: 7 }, (_, index) => `${name}-${index}`);
const uuids = (): string[] => Array.from({ length: 7 }, () => crypto.randomUUID());
const held = { projectId: 'proj_walk', word: 'walk', sessions: ids('sess'), prompts: uuids(), plans: uuids(), spores: ids('spore'), eventId: 'event', attachmentId: 'att_1', promptAt: {}, blobKey: 'a'.repeat(64),
  transcriptSession: 'sess-t', importedSession: 'sess-i', deletedSession: 'sess-d', curationRun: 'run-c', remote: 'github.com/example/walk', unit: { id: 'unit', sporeId: 'spore-u' }, grant: { id: 'grant', key: 'key' },
  runs: { finished: 'run-1', failed: 'run-2', held: 'run-3', queued: 'run-4' }, work: { learnedSession: 'sess-l', learnedTurn: 'turn-l', cardTurn: 'turn-c', stalePlan: 'plan-s', group: ids('spore') } };
const own = { memberId: 'mem_walk', machineId: 'machine_walk', tokenId: 'mt_walk', rootKey: 'a'.repeat(16), blobKey: 'b'.repeat(64), transcriptSession: 'sess-o' };
const at = { runnerId: 'runner', telemetryKeyId: 'key', backupId: 'backup-1', restoreId: 'restore-1', rereadJobId: 'job-1', installationId: '41', accountId: '9001', switchId: 'sw_1', testId: 'at_1' };
const asked = { target: { projectId: 'proj_walk' } as ParityTarget, project: 'proj_walk', held, persona: { name: 'owner', own } as unknown as Persona, at, now: Date.now() } as unknown as Asked;
/** Whatever a write was given, by any name. */
const needed = new Proxy({} as Needed, { get: (_, name) => String(name) });

const reads = CASES.filter(entry => entry.walk !== 'refusals'), writes = CASES.filter(entry => entry.walk === 'refusals');
const names = (cases: readonly Case[]): string[] => cases.map(({ name }) => name).sort();
/** Arguments every call carries or every list is followed by, which walk.ts sends itself. */
const CARRIED = new Set(['op', 'project', 'cursor']);

describe('the walk asks for everything the Deployment declares', () => {
  it('gives every read route a path that reaches it', () => {
    const unreached = reads.filter(({ route }) => route !== undefined).flatMap(entry => readsOf(entry, asked).flatMap(ask => {
      try { pathOf(entry, asked, ask); return []; } catch (error) { return [(error as Error).message]; }
    }));
    expect(unreached).toEqual([]);
  });

  it('gives every read of a tool its arguments, and names no read that is gone', () => {
    expect(names(reads.filter(entry => entry.tool !== undefined && !unserved(entry) && TOOL_ASKS[entry.name] === undefined))).toEqual([]);
    const known = new Set(names(reads));
    expect([...Object.keys(ROUTE_ASKS), ...Object.keys(TOOL_ASKS)].filter(name => !known.has(name))).toEqual([]);
  });

  it('gives every write a request, and names no write that is gone', () => {
    expect(Object.keys(WRITES).sort()).toEqual(names(writes));
  });

  it('sends every argument a tool declares, or says why none is sent', async () => {
    const sent = new Map<string, Set<string>>();
    for (const entry of CASES) {
      if (entry.tool === undefined) continue;
      const asks: Ask[] = entry.walk === 'refusals' ? [await WRITES[entry.name]!.ask(asked, needed)] : readsOf(entry, asked), given = sent.get(entry.tool.name) ?? new Set<string>();
      for (const { args } of asks) for (const [name, value] of Object.entries(args ?? {})) if (value !== undefined) given.add(name);
      sent.set(entry.tool.name, given);
    }
    const missing = [...TOOL_DEFINITIONS, ...RUN_DEFINITIONS].flatMap(({ name, inputSchema }) => Object.keys(inputSchema.properties ?? {})
      .filter(argument => !CARRIED.has(argument) && !sent.get(name)?.has(argument)).map(argument => `${name}.${argument}`));
    expect(missing.sort()).toEqual(Object.keys(NOT_ASKED).sort());
  });
});
