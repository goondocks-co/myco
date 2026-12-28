/**
 * The platform pieces auto-join stands on (#1547), run on every platform CI has, Windows among them: a repository's
 * lock (a `LifecycleLock`) is held by one attempt whatever else races for it, and is let go of by the system the moment
 * the attempt holding it dies; and a hook's append and a join's move of held capture keep apart. The join itself runs
 * in the member helper's join bucket, started as every helper is (`tests/runtime/spawn-detached.test.ts`).
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { takeRepositoryLock } from '@myco/member/auto-join.js';

const KEY = 'a'.repeat(16);
const home = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'myco-auto-join-lock-'));

describe('a repository lock', () => {
  it('is let go of by the system the moment the attempt holding it dies, with no wait for it to go stale', async () => {
    const mycoHome = home();
    const script = path.join(mycoHome, 'hold.ts');
    const module = path.resolve('packages/myco/src/member/auto-join.ts');
    fs.writeFileSync(script, `import { takeRepositoryLock } from ${JSON.stringify(module)};\nif (takeRepositoryLock(${JSON.stringify(KEY)}, ${JSON.stringify(mycoHome)}) === null) process.exit(3);\nprocess.stdout.write('held');\nawait Bun.sleep(60_000);\n`);
    const holder = Bun.spawn([process.execPath, script], { stdout: 'pipe', stderr: 'ignore' });
    await (holder.stdout as ReadableStream<Uint8Array>).getReader().read();
    expect(takeRepositoryLock(KEY, mycoHome)).toBeNull();
    holder.kill(9);
    await holder.exited;
    const taken = takeRepositoryLock(KEY, mycoHome);
    expect(taken).not.toBeNull();
    taken!.release();
  });

  it('goes to exactly one of many processes racing for it', async () => {
    const mycoHome = home();
    const script = path.join(mycoHome, 'race.ts');
    const module = path.resolve('packages/myco/src/member/auto-join.ts');
    // Each racer holds what it took for a while, so every other one meets it held.
    fs.writeFileSync(script, `import { takeRepositoryLock } from ${JSON.stringify(module)};\nconst lock = takeRepositoryLock(${JSON.stringify(KEY)}, ${JSON.stringify(mycoHome)});\nprocess.stdout.write(lock === null ? 'busy' : 'held');\nif (lock !== null) await Bun.sleep(3_000);\n`);
    const racers = Array.from({ length: 6 }, () => Bun.spawn([process.execPath, script], { stdout: 'pipe', stderr: 'ignore' }));
    const answers = await Promise.all(racers.map(async (p) => { const text = await new Response(p.stdout).text(); await p.exited; return text; }));
    expect(answers.filter((a) => a === 'held')).toHaveLength(1);
    expect(answers.filter((a) => a === 'busy')).toHaveLength(5);
  }, 20_000);
});
