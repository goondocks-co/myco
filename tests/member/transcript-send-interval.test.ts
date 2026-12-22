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
import { runDrain } from '@myco/cli/member.js';
import { TAIL_IDLE_MS } from '@myco/member/backlog.js';
import { TRANSCRIPT_SEND_INTERVAL_MS as INTERVAL } from '@myco/member/constants.js';
import { projectDiagnostics } from '@myco/member/diagnostics.js';
import { helperPaths } from '@myco/member/helper.js';
import { removeRegistryEntry, type RegistryEntry } from '@myco/member/registry.js';
import { readSessionState, updateSessionState } from '@myco/member/session-state.js';
import { MemberSpool } from '@myco/member/spool.js';
import { transcriptPointerFor } from '@myco/member/transcript.js';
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

it('sends the first bytes of a new subagent transcript at once, and leaves the rest of the session its own time', async () => {
  const parent = session('sess-parent');
  const child = path.join(mycoHome, 'child.jsonl');
  world.at(MINUTE, async () => {
    fs.writeFileSync(child, line('begins'));
    updateSessionState(world.spool.dir, 'sess-parent', (state) => { state.siblings[child] = transcriptPointerFor(child, 'machine_1')!; });
    await parent.midTurn('delegates');
  });
  await world.play();
  expect(minutes()).toEqual(['primary 0', 'subagent 1', 'primary 5']);
});

it('sends everything on an explicit drain, due or not', async () => {
  const drained = session('sess-drain');
  world.at(MINUTE, async () => {
    drained.write(line('more'));
    await runDrain(['--all'], { mycoHome, fetch: world.fetch, now: world.now, stdout: () => {} });
  });
  await world.play();
  expect(minutes()).toEqual(['primary 0', 'primary 1']);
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

it('sends held bytes as soon as the machine wakes from a sleep that outlasted their send, the helper and the quiet limit', async () => {
  const asleep = session('sess-asleep');
  world.at(MINUTE, () => asleep.midTurn('held'));
  world.at(90 * SECOND, () => world.jump(20 * MINUTE));
  await world.play();
  expect(minutes()).toEqual(['primary 0', 'primary 21']);
  expect(asleep.unsent()).toBe(0);
});

it('sends held bytes on time when a hook just before leaves the helper busy past the instant', async () => {
  const late = session('sess-late');
  world.at(10 * SECOND, () => late.write(line('early')));
  world.at(INTERVAL - 2 * SECOND, () => late.midTurn('just before'));
  await world.play();
  expect(minutes()).toEqual(['primary 0', 'primary 5']);
});

it('releases a killed harness\'s unfinished last record once its file has been quiet', async () => {
  const killed = session('sess-killed');
  world.at(MINUTE, () => killed.write(`${line('whole')}{"type":"assistant","mess`));
  await world.play();
  expect(minutes().slice(0, 2)).toEqual(['primary 0', 'primary 5']);
  expect(killed.unsent()).toBe(0);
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

it('ends a waiting helper that a purge tells to stop, with no successor and nothing more sent', async () => {
  const told = session('sess-told');
  world.at(MINUTE, () => {
    told.write(line('unsent'));
    const { stop, dirty } = helperPaths('proj_1', mycoHome, SERVER);
    fs.writeFileSync(stop, '');
    fs.utimesSync(stop, new Date(), new Date());
    fs.writeFileSync(dirty, '');
  });
  expect(await world.play()).toBeLessThan(MINUTE + PROMPT);
  expect(minutes()).toEqual(['primary 0']);
});

it('sends what a transcript holds before a compaction may rewrite it', async () => {
  const compacted = session('sess-compact');
  world.at(MINUTE, async () => {
    compacted.write(line('before'));
    await compacted.hook('pre-compact');
  });
  world.at(MINUTE + PROMPT, () => expect(compacted.unsent()).toBe(0));
  await world.play();
  expect(minutes().slice(0, 2)).toEqual(['primary 0', 'primary 1']);
});

it('sends at once when the clock is set back past the last send', async () => {
  const early = session('sess-clock');
  world.at(MINUTE, () => early.midTurn('before'));
  world.at(90 * SECOND, () => {
    expect(early.unsent()).toBeGreaterThan(0);
    world.jump(-10 * MINUTE);
    world.at(90 * SECOND - 10 * MINUTE + PROMPT, () => expect(early.unsent()).toBe(0));
  });
  await world.play();
  expect(world.pieces).toHaveLength(2);
});

it('sends what a transcript still held when its session moves to another file, before the new one', async () => {
  const moved = session('sess-moved');
  const later = path.join(mycoHome, 'later.jsonl');
  fs.writeFileSync(later, line('elsewhere'));
  world.at(MINUTE, () => { moved.write(line('unsent when it moved')); return moved.hook('stop', later); });
  await world.play();
  const ids = world.pieces.map((piece) => piece.transcriptId);
  expect(ids.map((id) => id === ids[0])).toEqual([true, true, false]);
});
