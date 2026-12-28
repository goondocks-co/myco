import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'bun:test';

import { BUNDLED_MANIFESTS } from '@myco/symbionts/manifests.generated.js';
import { expandRoot } from '@myco/symbionts/transcript-discovery.js';
import { isMemberStatePath } from '@myco/member/import.js';
import { memberOwnedTranscriptRoots } from '@myco/member/retention.js';
import { pluginTestEnv, snippetModule } from '../support/plugin-snippet.js';

/** The environment every path in these tests resolves against. */
const ENV = { HOME: '/fixture/myco-fixture-home', MYCO_HOME: '/fixture/myco-fixture-home/.myco' } as NodeJS.ProcessEnv;
const ROUTING_KEY = '0123456789abcdef/project';

describe('native plugin transcripts', () => {
  /**
   * The pruner's safety boundary. A store any manifest declares `harness` is
   * the agent's own and holds the user's history; deleting one is not
   * recoverable. Today the pruner only looks in one directory, which is a
   * property held by construction rather than asserted — so it is asserted.
   */
  it('never prunes a store any manifest declares the harness owns', () => {
    const pruned = memberOwnedTranscriptRoots(ENV);
    const harnessOwned = BUNDLED_MANIFESTS
      .filter((m) => m.capture?.transcriptDiscovery && m.capture.transcriptDiscovery.retention !== 'member')
      .flatMap((m) => m.capture!.transcriptDiscovery!.roots.map((root) => expandRoot(root, ENV)));

    expect(harnessOwned.length).toBeGreaterThan(0);
    for (const root of harnessOwned) {
      for (const target of pruned) {
        expect({ root, insidePruned: root === target || root.startsWith(`${target}${path.sep}`) })
          .toEqual({ root, insidePruned: false });
      }
    }
    // Nor does the import read, for any agent, a folder Myco keeps its own state in.
    expect(BUNDLED_MANIFESTS.flatMap((m) => m.capture?.transcriptDiscovery?.roots ?? [])
      .filter((root) => isMemberStatePath(`${expandRoot(root, ENV)}/any/file.jsonl`, ENV.MYCO_HOME!))).toEqual([]);
  });
});

/**
 * The shipped snippet's own functions, transpiled and run.
 *
 * Every gate below drives real plugin code rather than a restatement of it:
 * a rename or a changed rule inside the snippet moves what these observe.
 */
describe('one instance speaks for a session', () => {
  it('keeps raw capture on its verified destination through a temporary routing refresh failure', () => {
    const env = pluginTestEnv();
    const noted: string[] = [];
    let available = true;
    const mod = snippetModule(env, [], noted, undefined, () => available ? ROUTING_KEY : null);
    expect(mod.holdsSessionClaim('/repo', 'opencode', 'same')).toBe(true);
    available = false;
    mod.appendTranscriptLine('/repo', 'opencode', 'same', { type: 'prompt', text: 'durable while binary unavailable' });
    const file = mod.transcriptPathFor('/repo', 'opencode', 'same');
    expect(fs.readFileSync(file, 'utf8')).toContain('durable while binary unavailable');
    expect(noted.join('')).toContain('remains pinned');
  });

  it('holds capture when the binary cannot name its route', () => {
    const env = pluginTestEnv();
    const hooks: { args: string[] }[] = [];
    const mod = snippetModule(env, hooks, [], undefined, null);
    mod.appendTranscriptLine('/repo', 'opencode', 'same', { type: 'prompt' });
    mod.runMycoHook('/repo', 'opencode', 'same', 'session-start', {});
    expect(hooks).toEqual([]);
    expect(fs.existsSync(path.join(env.MYCO_HOME!, 'member', 'transcripts'))).toBe(false);
  });

  it('does not invoke a hook with a transcript path from another route', () => {
    const env = pluginTestEnv();
    const hooks: { args: string[] }[] = [];
    const mod = snippetModule(env, hooks);
    mod.runMycoHook('/repo', 'opencode', 'same', 'session-start', {
      transcript_path: path.join(env.MYCO_HOME!, 'member', 'transcripts', 'fedcba9876543210/project', 'opencode', 'same.jsonl'),
    });
    expect(hooks).toEqual([]);
  });

  it('lets only the first live instance write, so two installs do not double every turn', () => {
    const env = pluginTestEnv();
    const first = snippetModule(env);
    const second = snippetModule(env);
    // Asserted before the file is read: a claim that could not be taken would
    // otherwise surface as a missing transcript, which reads like the write
    // path failing rather than the claim.
    expect({ first: first.holdsSessionClaim('/repo', 'opencode', 'ses_1'), second: second.holdsSessionClaim('/repo', 'opencode', 'ses_1') })
      .toEqual({ first: true, second: false });
    for (const mod of [first, second]) {
      mod.appendTranscriptLine('/repo', 'opencode', 'ses_1', { type: 'prompt', text: 'x' });
      mod.appendTranscriptLine('/repo', 'opencode', 'ses_1', { type: 'response', text: 'y' });
    }
    const written = fs.readFileSync(first.transcriptPathFor('/repo', 'opencode', 'ses_1'), 'utf-8')
      .split('\n').filter(Boolean).length;
    expect(written).toBe(2);
  });

  it('takes over a session whose claim went stale, whatever pid it names', () => {
    // A pid recycled onto an unrelated live process would otherwise hold a
    // session nobody is writing, and that session would capture nothing for
    // its whole life. The claim records when it was last written, so liveness
    // is "still writing" rather than "a pid answers".
    const env = pluginTestEnv();
    const mod = snippetModule(env);
    const claim = path.join(env.MYCO_HOME!, 'member', 'claims', ROUTING_KEY, 'opencode-ses_stale.lock');
    fs.mkdirSync(path.dirname(claim), { recursive: true });
    // This process is live and is not the holder: exactly the recycled-pid case.
    fs.writeFileSync(claim, `other-instance ${Date.now() - mod.CLAIM_STALE_MS - 1000}`);

    expect(mod.holdsSessionClaim('/repo', 'opencode', 'ses_stale')).toBe(true);
    mod.appendTranscriptLine('/repo', 'opencode', 'ses_stale', { type: 'prompt', text: 'x' });
    expect(fs.readFileSync(mod.transcriptPathFor('/repo', 'opencode', 'ses_stale'), 'utf-8').split('\n').filter(Boolean)).toHaveLength(1);
  });

  it('runs no hook from an instance displaced while it was idle', () => {
    // The write path re-reads the claim; the hook path has to as well. An
    // instance that remembered holding the session would keep injecting after
    // another took it — and an agent that never appends, like Pi, reaches that
    // state on every session once its claim ages.
    const env = pluginTestEnv();
    const firstSpawns: { args: string[] }[] = [];
    const secondSpawns: { args: string[] }[] = [];
    const first = snippetModule(env, firstSpawns);
    const second = snippetModule(env, secondSpawns);

    expect(first.runMycoHook('/repo', 'opencode', 'ses_idle', 'session-start', {})).not.toBeNull();

    // The holder falls idle long enough for its claim to age, and the other
    // instance takes the session through the real path.
    const claim = path.join(env.MYCO_HOME!, 'member', 'claims', ROUTING_KEY, 'opencode-ses_idle.lock');
    const [instance] = fs.readFileSync(claim, 'utf-8').split(/\s+/);
    fs.writeFileSync(claim, `${instance} ${Date.now() - first.CLAIM_STALE_MS - 1000}`);
    expect(second.holdsSessionClaim('/repo', 'opencode', 'ses_idle')).toBe(true);

    first.runMycoHook('/repo', 'opencode', 'ses_idle', 'user-prompt-submit', {});
    second.runMycoHook('/repo', 'opencode', 'ses_idle', 'user-prompt-submit', {});
    expect({ displaced: firstSpawns.length, holder: secondSpawns.length }).toEqual({ displaced: 1, holder: 1 });

    // Nor does an instance that ends a session before it finds out give up the claim the other holds.
    const later = claim.replace('ses_idle', 'ses_later');
    expect(first.holdsSessionClaim('/repo', 'opencode', 'ses_later')).toBe(true);
    fs.writeFileSync(later, `${instance} ${Date.now() - first.CLAIM_STALE_MS - 1000}`);
    expect(second.holdsSessionClaim('/repo', 'opencode', 'ses_later')).toBe(true);
    const held = fs.readFileSync(later, 'utf-8');
    first.releaseSessionClaim('/repo', 'opencode', 'ses_later');
    expect(fs.readFileSync(later, 'utf-8')).toBe(held);
  });
});

describe('the hook a plugin runs', () => {
  it('notes what the hook says on stderr, each line once per session, so a hook that refuses to capture is seen', () => {
    const noted: string[] = [];
    const refusal = '[myco] member: hook command must declare --symbiont <harness> — no capture\n';
    const mod = snippetModule(pluginTestEnv(), [], noted, () => ({ status: 0, stdout: '', stderr: refusal }));
    mod.runMycoHook('/repo', 'opencode', 'ses_said', 'session-start', {});
    mod.runMycoHook('/repo', 'opencode', 'ses_said', 'user-prompt-submit', {});
    const said = noted.filter((l) => l.includes('must declare --symbiont'));
    expect(said).toEqual(['[myco] opencode session ses_said: member: hook command must declare --symbiont <harness> — no capture\n']);
  });
});
