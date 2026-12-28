import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from "../support/fenced-fs.mjs";
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  CommandCancelled, CommandTimedOut, isCommandFailure,
  systemRunner,
} from '@myco/server/runner.js';

/**
 * A deadline ends what the command started, not just the command.
 *
 * The launcher pattern this path actually uses is `npx <tool>`: the tool is a child of its own launcher, it inherits
 * the pipes, and it is the thing sending statements. A deadline that signals only the launcher leaves that tool
 * running — free to write after the deadline — and `close` then waits for it to let the pipes go, so the caller waits
 * for the very process the deadline was meant to end.
 */
describe('a command that outran its deadline', () => {
  it('GATE: ends the processes it started, and answers at its deadline rather than waiting for their pipes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'myco-runner-deadline-'));
    try {
      const marker = join(root, 'late-write');
      const pidFile = join(root, 'child.pid');
      // A launcher whose child writes well after a 300 ms deadline, then outlives it. The write is that far out
      // because ending a tree is not instantaneous everywhere: a process group goes at once, `taskkill` is a
      // process of its own that has to run. The gap has to be larger than the platform's, or the test would be
      // reporting its cleanup latency as a defect.
      const lateWriteMs = process.platform === 'win32' ? 2500 : 1200;
      const grandchild = `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));`
        + `setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(marker)},'wrote after the deadline'),${lateWriteMs});`
        + 'setTimeout(()=>process.exit(0),4000);';
      const launcher = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'inherit'});`
        + 'setTimeout(()=>{},5000);';
      const started = Date.now();
      const refused = await systemRunner().run(process.execPath, ['-e', launcher], { timeoutMs: 300 })
        .catch((err: unknown) => err as Error);
      const elapsed = Date.now() - started;

      expect(refused).toBeInstanceOf(CommandTimedOut);
      // What it says about the tree is what ending it actually answered, and here that is success.
      expect((refused as CommandTimedOut).treeEnd).toBe('ended');
      expect((refused as CommandTimedOut).message).toContain('the processes it started were ended');
      // The call answers at its own deadline, not once the tree's pipes close — which is what made a 300 ms
      // deadline answer after 1664 ms. Windows spends its own bounded run on `taskkill` before answering.
      expect(elapsed).toBeLessThan(process.platform === 'win32' ? 2000 : 900);
      // Past the moment that write was due: it must never arrive.
      await Bun.sleep(Math.max(0, lateWriteMs + 700 - (Date.now() - started)));
      expect(existsSync(marker)).toBe(false);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      const alive = (): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
      expect(alive()).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

/**
 * The same refusals, through the runner's own signalling rather than the classifiers alone.
 *
 * `process.kill` IS the seam the POSIX branch ends a tree with, so these replace it for the length of one
 * deadline and read what the caller is told. Each one then ends the real tree itself, so nothing is left behind.
 */
describe.skipIf(process.platform === 'win32')('a deadline whose group signal is refused', () => {
  /** A launcher that records its own pid and its child's, and keeps both alive well past any deadline here. */
  const launcher = (root: string): { argv: string[]; pids: () => number[] } => {
    const leaderFile = join(root, 'leader.pid');
    const childFile = join(root, 'child.pid');
    const grandchild = `require('fs').writeFileSync(${JSON.stringify(childFile)},String(process.pid));`
      + 'setTimeout(()=>process.exit(0),4000);';
    const code = `require('fs').writeFileSync(${JSON.stringify(leaderFile)},String(process.pid));`
      + `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'inherit'});`
      + 'setTimeout(()=>{},4000);';
    return {
      argv: ['-e', code],
      pids: () => [leaderFile, childFile].filter((f) => existsSync(f)).map((f) => Number(readFileSync(f, 'utf8'))),
    };
  };

  /** Runs one bounded command with `process.kill` replaced, and ends whatever it left running. */
  const withSignal = async (
    kill: (real: typeof process.kill, pid: number, signal?: string | number) => boolean,
  ): Promise<CommandTimedOut> => {
    const root = mkdtempSync(join(tmpdir(), 'myco-runner-signal-'));
    const real = process.kill.bind(process);
    const spawned = launcher(root);
    try {
      process.kill = ((pid: number, signal?: string | number) => kill(real, pid, signal)) as typeof process.kill;
      const refused = await systemRunner().run(process.execPath, spawned.argv, { timeoutMs: 300 })
        .catch((err: unknown) => err as Error);
      if (!(refused instanceof CommandTimedOut)) throw new Error(`the run did not time out: ${String(refused)}`);
      return refused;
    } finally {
      process.kill = real;
      // The tree really is still running — that is the point of the test — so end it for real.
      for (const pid of spawned.pids()) { try { real(pid, 'SIGKILL'); } catch { /* already gone */ } }
      rmSync(root, { recursive: true, force: true });
    }
  };

  it('GATE: reports a tree it could not end, and never repairs it by ending the leader', async () => {
    // The group signal is denied; the leader itself would still take one. Ending the leader would leave every
    // process it started running, so it cannot make this cleanup a success.
    const refused = await withSignal((real, pid, signal) => {
      if (pid < 0) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      return real(pid, signal as NodeJS.Signals);
    });

    expect(refused.treeEnd).toBe('failed');
    expect(refused.message).toContain('could NOT be ended and may still be running');
  });
});

/**
 * Withdrawal: a caller that owns a long command needs to be able to stop owning it.
 *
 * What the deadline already does, a caller may now ask for, and it answers the same way: the command and the
 * processes it started are ended, and what that managed is reported rather than assumed.
 */
describe('a withdrawn command', () => {
  /**
   * A launcher whose child keeps writing, so ending the command has to end a tree rather than one process.
   *
   * Both are this runtime, started the way the deadline fixtures above start theirs: every platform in this
   * project runs the same executable, and a shell is not one of them.
   */
  const writing = (root: string): { argv: string[]; marker: string } => {
    const marker = join(root, 'alive');
    const grandchild = `const fs=require('fs');setInterval(()=>fs.appendFileSync(${JSON.stringify(marker)},'.'),50);`
      + 'setTimeout(()=>process.exit(0),8000);';
    const code = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'inherit'});`
      + 'setTimeout(()=>{},8000);';
    return { argv: ['-e', code], marker };
  };

  it('ends the command and what it started, and says what that ended', async () => {
    const root = mkdtempSync(join(tmpdir(), 'myco-runner-withdraw-'));
    const withdrawing = new AbortController();
    try {
      const child = writing(root);
      const running = systemRunner().run(process.execPath, child.argv, { signal: withdrawing.signal });
      // Wait for the command's own child to be writing, so there is a tree to end.
      for (let waited = 0; waited < 200 && !existsSync(child.marker); waited += 1) await Bun.sleep(25);
      expect(existsSync(child.marker)).toBe(true);
      withdrawing.abort();
      const refusal = await running.then(() => null).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(CommandCancelled);
      expect((refusal as CommandCancelled).treeEnd).toBe('ended');
      expect((refusal as CommandCancelled).message).toContain('withdrawn by its caller');
      expect(isCommandFailure(refusal)).toBe(true);
      // Nothing of that tree is writing any more, which is what `ended` claims. Each pause is many times the
      // child's own 50 ms interval, and on Windows longer than the bounded run `taskkill` takes to end a tree.
      const pauseMs = process.platform === 'win32' ? 1_000 : 300;
      await Bun.sleep(pauseMs);
      const settled = readFileSync(child.marker, 'utf8').length;
      await Bun.sleep(pauseMs);
      expect(readFileSync(child.marker, 'utf8').length).toBe(settled);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('GATE: starts nothing for a caller that has already withdrawn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'myco-runner-prewithdrawn-'));
    const marker = join(root, 'ran');
    const withdrawn = new AbortController();
    withdrawn.abort();
    try {
      const refusal = await systemRunner()
        .run(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'ran')`], { signal: withdrawn.signal })
        .then(() => null)
        .catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(CommandCancelled);
      // Nothing was started, so nothing of a tree is running — which is what `absent` says, not `ended`.
      expect((refusal as CommandCancelled).treeEnd).toBe('absent');
      expect(isCommandFailure(refusal)).toBe(true);
      // A command that had run would have written this before now.
      await Bun.sleep(500);
      expect(existsSync(marker)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
