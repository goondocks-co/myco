/**
 * The sign-ins this runner holds itself: the single writer of `<runner folder>/logins/<agent>/<login id>/`.
 *
 * Each folder is one agent's configuration home for one login, made by that agent's own sign-in and readable by the
 * runner's user alone. Nothing here reads what a login file holds: a login is told from its file being there, and one a
 * provider refused is marked beside it, and reported as ended, until it works again or is made anew. A login id comes
 * from the server, so it is held to a name that can't leave the folder, and no link is followed on the way to one.
 */
import nodeFs from 'node:fs';
import { basename, join } from 'node:path';
import { harnessById, HARNESSES } from './harnesses.js';

const { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } = nodeFs;

/** The folder of a runner's own sign-ins, inside the runner's folder. */
export const RUNNER_LOGINS_DIRNAME = 'logins';
const LOGIN_DIR_MODE = 0o700;
const LOGIN_FILE_MODE = 0o600;
/** Marks a login its provider refused, beside the login file. */
const ENDED_MARKER = '.myco-ended';
/** A name that is one folder: it opens with a letter or a digit, so it is never `.`, `..` or hidden. */
const LOGIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** A runner sign-in as the server is told of it. */
export interface RunnerSignIn { loginId: string; agent: string; signedIn: boolean }

export interface RunnerLogins {
  /** The login's folder, made where it is absent, private to this user, and the file the agent keeps the login in there. */
  prepare(agent: string, loginId: string): { folder: string; file: string; created: boolean };
  /** The login's file, or null where none is held. One its provider refused is still answered: a refusal can pass. */
  file(agent: string, loginId: string): string | null;
  /** Record whether the provider took the login the last time it was used. */
  observed(agent: string, loginId: string, accepted: boolean): void;
  /** Every sign-in held here, by login id. */
  held(): RunnerSignIn[];
  /** Delete these logins' folders and nothing else; answers the ids that were here. */
  remove(loginIds: readonly string[]): string[];
}

function entryAt(path: string): 'folder' | 'file' | 'other' | null {
  try {
    const found = lstatSync(path);
    return found.isDirectory() ? 'folder' : found.isFile() ? 'file' : 'other';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function privateFolder(path: string): boolean {
  const found = entryAt(path);
  if (found !== null && found !== 'folder') throw new Error('A runner sign-in folder is not a folder.');
  if (found === null) mkdirSync(path, { recursive: true, mode: LOGIN_DIR_MODE });
  chmodSync(path, LOGIN_DIR_MODE);
  return found === null;
}

/** The name an agent keeps its login under in its configuration home, or null for one that keeps it in no file. */
function loginFileName(agent: string): string | null {
  const credential = harnessById(agent)?.credential;
  return credential?.kind === 'file' ? basename(credential.path) : null;
}

/** Delete every sign-in in a runner's folder, for a runner its server has removed. */
export function removeRunnerLogins(runnerFolder: string): void {
  rmSync(join(runnerFolder, RUNNER_LOGINS_DIRNAME), { recursive: true, force: true });
}

export function runnerLogins(root: string): RunnerLogins {
  const folderOf = (agent: string, loginId: string): string => {
    if (harnessById(agent) === null || !LOGIN_ID.test(loginId)) throw new Error('Invalid runner sign-in.');
    return join(root, agent, loginId);
  };
  /** Whether every folder down to this login's is a real one, so nothing outside `root` is read or deleted through a link. */
  const reached = (agent: string, folder: string): boolean => [root, join(root, agent), folder].every((path) => entryAt(path) === 'folder');
  const file = (agent: string, loginId: string): string | null => {
    const folder = folderOf(agent, loginId);
    const name = loginFileName(agent);
    if (name === null || !reached(agent, folder)) return null;
    const at = join(folder, name);
    return entryAt(at) === 'file' && lstatSync(at).size > 0 ? at : null;
  };
  const folders = (): { agent: string; loginId: string; folder: string }[] => HARNESSES.flatMap(({ id: agent }) =>
    entryAt(root) !== 'folder' || entryAt(join(root, agent)) !== 'folder' ? []
      : readdirSync(join(root, agent)).filter((name) => LOGIN_ID.test(name) && entryAt(join(root, agent, name)) === 'folder')
        .map((loginId) => ({ agent, loginId, folder: join(root, agent, loginId) })));
  return {
    file,
    prepare(agent, loginId) {
      const folder = folderOf(agent, loginId);
      const name = loginFileName(agent);
      if (name === null) throw new Error('This agent keeps its login in no file.');
      privateFolder(root);
      privateFolder(join(root, agent));
      const created = privateFolder(folder);
      const at = join(folder, name), found = entryAt(at);
      if (found !== null && found !== 'file') throw new Error('A runner sign-in file is not a file.');
      return { folder, file: at, created };
    },
    observed(agent, loginId, accepted) {
      const folder = folderOf(agent, loginId);
      if (!reached(agent, folder)) return;
      const marker = join(folder, ENDED_MARKER);
      rmSync(marker, { recursive: true, force: true });
      if (!accepted) writeFileSync(marker, '', { mode: LOGIN_FILE_MODE, flag: 'wx' });
    },
    held: () => folders().map(({ agent, loginId, folder }) => ({ loginId, agent, signedIn: file(agent, loginId) !== null && entryAt(join(folder, ENDED_MARKER)) === null })),
    remove(loginIds) {
      const removed = folders().filter(({ loginId }) => loginIds.includes(loginId));
      for (const { folder } of removed) rmSync(folder, { recursive: true, force: true });
      return removed.map(({ loginId }) => loginId);
    },
  };
}
