/**
 * When transcript bytes leave: the first at once, everything at a turn's end, and otherwise every five minutes while a
 * turn runs, sent by the helper itself when no hook follows. Hooks, helpers and the Deployment share one scripted
 * clock: a sleeping helper moves it, and what the script holds for that instant runs while the helper waits.
 */
import { afterEach, beforeEach, expect, it, setSystemTime } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { captureHealthChecks } from '@myco/cli/doctor-capture.js';
import { runHelperVerb } from '@myco/cli/member-helper.js';
import { TAIL_IDLE_MS } from '@myco/member/backlog.js';
import { TRANSCRIPT_SEND_INTERVAL_MS as INTERVAL } from '@myco/member/constants.js';
import { projectDiagnostics } from '@myco/member/diagnostics.js';
import { removeRegistryEntry, type RegistryEntry } from '@myco/member/registry.js';
import { readSessionState } from '@myco/member/session-state.js';
import { MemberSpool } from '@myco/member/spool.js';
import type { DetachedSpawn } from '@myco/runtime/spawn-detached.js';
import { registerTestMember, runHook, type HookName } from './helpers/hooks.js';
import { memberRig, tempMycoHome } from './helpers/server.js';

const SERVER = 'https://member-test.invalid';
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
/** How late a send may be: one poll of a waiting helper, or one hand-over to its successor. */
const PROMPT = 5 * SECOND;
const savedHome = process.env.MYCO_HOME;
let mycoHome: string;
let world: Awaited<ReturnType<typeof scripted>>;

async function scripted() {
  const rig = await memberRig();
  const entry: RegistryEntry = registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: 'proj_1', expiresAt: rig.expiresAt, serverUrl: SERVER });
  const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: SERVER }, { mycoHome });
  const start = Date.now();
  let clock = start;
  const steps: Array<{ at: number; run: () => unknown }> = [];
  const pieces: Array<{ at: number; transcriptId: string; role: string }> = [];
  const starts: string[][] = [];
  const now = () => clock;
  const moveTo = (at: number) => { clock = at; setSystemTime(new Date(at)); };
  const spawn: DetachedSpawn = (_command, args) => { starts.push([...args]); return { started: true, pid: process.pid }; };
  const fetch: typeof rig.fetch = async (input, init) => {
    const request = new Request(input, init);
    const body = new URL(request.url).pathname === '/events' ? await request.clone().json() as { kind: string; payload: { transcriptId: string; role: string } } : null;
    const answer = await rig.fetch(request);
    if (body?.kind === 'transcript.segment' && answer.ok) pieces.push({ at: clock - start, transcriptId: body.payload.transcriptId, role: body.payload.role });
    return answer;
  };
  const runDue = async () => { while (steps.length > 0 && steps[0]!.at <= clock) await steps.shift()!.run(); };
  return {
    entry, spool, pieces, now, fetch,
    at: (offset: number, run: () => unknown) => { steps.push({ at: start + offset, run }); steps.sort((a, b) => a.at - b.at); },
    /** The machine's clock jumps, set back or carried on by a sleep, and what the script still holds moves with it. */
    jump: (ms: number) => { moveTo(clock + ms); for (const step of steps) step.at += ms; },
    hook: (name: HookName, input: Record<string, unknown>) => runHook(name, { cwd: process.cwd(), ...input }, { fetch, now, helperSpawn: spawn }),
    /** Run the script, and every helper it starts, until neither is left; answers when the last helper ended. */
    async play(): Promise<number> {
      while (starts.length > 0 || steps.length > 0) {
        const args = starts.shift();
        if (args === undefined) { moveTo(Math.max(clock, steps[0]!.at)); await runDue(); continue; }
        const sleep = async (ms: number) => { moveTo(clock + ms); await runDue(); };
        await runHelperVerb(args.slice(args.indexOf('helper') + 1), { fetch, now, spawn, sleep, keepStderr: true, keepCurrent: () => null });
      }
      return clock - start;
    },
  };
}

beforeEach(async () => {
  process.env.MYCO_HOME = mycoHome = tempMycoHome();
  world = await scripted();
});
afterEach(() => { setSystemTime(); process.env.MYCO_HOME = savedHome; });

const line = (text: string) => JSON.stringify({ type: 'assistant', uuid: crypto.randomUUID(), message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n';
/** A session whose transcript has a first line, and its hooks: `midTurn` is one whose record is delivered at once, so it starts a helper. */
function session(id: string) {
  const file = path.join(mycoHome, `${id}.jsonl`);
  fs.writeFileSync(file, line('first'));
  const write = (text: string) => fs.appendFileSync(file, text);
  const hook = (name: HookName, transcript = file) => world.hook(name, { session_id: id, transcript_path: transcript });
  const midTurn = (text: string) => { write(line(text)); return hook('post-compact'); };
  const state = () => readSessionState(world.spool.dir, id);
  world.at(0, () => midTurn('begins'));
  return { write, hook, midTurn, state, unsent: () => fs.statSync(state().transcript!.path).size - state().transcript!.nextOffset };
}
/** Each piece that reached the Deployment: whose transcript, and the minute it came in. */
const minutes = () => world.pieces.map((piece) => `${piece.role} ${Math.floor(piece.at / MINUTE)}`);

it('sends a turn\'s first bytes at once, the rest every interval however many hooks fire, and all of it at its end', async () => {
  const busy = session('sess-busy');
  const end = 7 * MINUTE + 5 * SECOND;
  for (let at = 10 * SECOND; at < end; at += 10 * SECOND) world.at(at, () => busy.midTurn(`step ${at}`));
  // Only transcripts wait: every record has left soon after its hook.
  world.at(MINUTE + SECOND, () => expect(world.spool.sessionIds()).toEqual([]));
  world.at(end, async () => {
    fs.mkdirSync(path.join(mycoHome, 'sess-busy', 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(mycoHome, 'sess-busy', 'subagents', 'agent-1.jsonl'), line('from the subagent'));
    await busy.hook('stop');
  });
  const ended = await world.play();
  expect(minutes().sort()).toEqual(['primary 0', 'primary 5', 'primary 7', 'subagent 7']);
  const [first, second, ...atEnd] = world.pieces.map((piece) => piece.at);
  expect(first).toBeLessThan(PROMPT);
  expect(second! - first!).toBeGreaterThanOrEqual(INTERVAL);
  expect(Math.max(...atEnd) - end).toBeLessThan(PROMPT);
  expect(busy.unsent()).toBe(0);
  // No helper stays once the turn has ended.
  expect(ended - end).toBeLessThan(2 * PROMPT);
});

it('still sends the tail of a turn no hook speaks for again, across helpers, and reads as up to date while it waits', async () => {
  const silent = session('sess-silent');
  world.at(MINUTE, () => silent.midTurn('a call'));
  world.at(MINUTE + 20 * SECOND, () => silent.write(line('the last words')));
  world.at(2 * MINUTE, () => {
    expect(silent.unsent()).toBeGreaterThan(0);
    expect(captureHealthChecks(mycoHome, [world.entry], world.now(), new Set([SERVER]))[0]).toMatchObject({ status: 'ok', summary: 'nothing waiting to deliver.' });
    const { latch, refusals, captureLoss, spool } = projectDiagnostics(world.entry, mycoHome, world.now());
    expect({ latch, refused: refusals.entries, captureLoss, events: spool.unacknowledgedTotal }).toEqual({ latch: null, refused: [], captureLoss: { readable: true, payloads: 0, plans: 0, records: 0 }, events: 0 });
    expect(silent.state().transcriptRetry).toBeUndefined();
  });
  // The helper is no resident: it goes once the session has been quiet long enough.
  expect(await world.play()).toBeLessThan(INTERVAL + TAIL_IDLE_MS + MINUTE);
  expect(minutes()).toEqual(['primary 0', 'primary 5']);
  expect(silent.unsent()).toBe(0);
});

it('ends its helper, and leaves no folder behind, when the member\'s capture is discarded under it', async () => {
  session('sess-purged');
  world.at(MINUTE, () => {
    removeRegistryEntry(world.entry.root, mycoHome);
    fs.rmSync(world.spool.dir, { recursive: true });
  });
  expect(await world.play()).toBeLessThan(MINUTE + PROMPT);
  expect(fs.existsSync(world.spool.dir)).toBe(false);
});
