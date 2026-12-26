/** `myco update` on the machine that also keeps the server up to date: the server goes first, in the same run. */
import { serverCommand } from '@goondocks/myco-shared/server-update';
import { keptHere } from '../runner/served-release.js';
import { recordServedRelease } from '../runner/update.js';
import { ConfirmedServerChanged, type Binding } from '../runtime/operator-state.js';
import { askOnTerminal, confirm, type Ask } from '../setup/prompt.js';
import type { HeldRelease } from '../upgrade/release-choice.js';

export interface ServerFirstDeps {
  /** Asks the person; without a terminal nothing is asked and no server is changed. */
  ask?: Ask;
  /** Updates the server `confirmed` names, and no other, and answers the release it then runs. */
  updateServer?: (home: string, confirmed: Binding) => Promise<string>;
}

/** Whether this run is to lead through a server: a person is there to ask, and this machine keeps one of the servers its runners work for up to date. */
export const mayLead = (home: string, urls: readonly string[], deps: ServerFirstDeps): boolean =>
  (deps.ask !== undefined || process.stdin.isTTY === true) && urls.some(url => keptHere(home, url) !== undefined);

/**
 * Updates each server that holds this machine back and that this machine keeps up to date, on the person's yes. `find`
 * names the release held back now. Answers `updated` where a server moved and this machine may go on, `none` where
 * there was no such server, and `stay` where this machine stays as it is, with the reason and the next step said.
 */
export async function serverFirst(home: string, find: () => Promise<HeldRelease | undefined>, deps: ServerFirstDeps): Promise<'none' | 'updated' | 'stay'> {
  const updated = new Map<string, string>();
  for (;;) {
    const held = await find();
    if (held === undefined) break;
    const { version, by: { url, release } } = held;
    const kept = keptHere(home, url);
    if (kept === undefined) break;
    const next = `${serverCommand('update', kept.target)}, then myco update`;
    const done = [...updated].map(([server, serving]) => `${server} runs ${serving} now. `).join('');
    const now = updated.get(url);
    if (now !== undefined) {
      console.log(`${url} runs ${now}, the newest release on its channel, so this machine can't take Myco ${version} yet. To go further, change the server's release channel under Health › Server updates, then run myco update again.`);
      process.exitCode = 1;
      return 'stay';
    }
    const yes = await confirm(deps.ask ?? askOnTerminal,
      `Myco ${version} is out. This machine also keeps ${url} up to date, and that server goes first${release === null ? '' : `: it runs ${release}`}. Update the server now, then this machine?`, 'an interactive terminal', true);
    if (!yes) {
      console.log(`${done === '' ? 'Nothing was changed.' : `${done}${url} was not updated, and this machine stays as it is.`} When you are ready, run ${next}.`);
      return 'stay';
    }
    try {
      const serving = await (deps.updateServer ?? (await import('./server-operator.js')).updateServerHere)(home, kept);
      recordServedRelease(home, url, serving);
      updated.set(url, serving);
      console.log(`${url} runs ${serving}.`);
    } catch (error) {
      console.error(`The server update did not finish: ${error instanceof Error ? error.message : String(error)}`);
      console.log(`${done}This machine stays as it is. Next: ${error instanceof ConfirmedServerChanged ? 'myco update' : next}.`);
      process.exitCode = 1;
      return 'stay';
    }
  }
  if (updated.size === 0) return 'none';
  console.log('Now this machine.');
  return 'updated';
}
