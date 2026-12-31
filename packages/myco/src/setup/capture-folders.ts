import { AUTO_JOIN_ROOTS_LEAF, CAPTURE_FOLDERS_PATH, captureFolderRefusal, MACHINE_SETTING_SPECS } from '@goondocks/myco-shared/member-protocol';
import { openDeploymentRequests } from '../cli/deployment-reader.js';
import { machineAutoJoinLeaves, readMachineSettings, seedMachineSettings } from '../member/machine-settings.js';
import { readDeploymentMembership } from '../member/registry.js';
import type { FetchLike } from '../member/transport.js';
import type { Ask } from './prompt.js';

/** How often a refused answer is asked again before sign-in carries on without one. */
const ATTEMPTS = 3;
const { maxItems, maxChars } = MACHINE_SETTING_SPECS[AUTO_JOIN_ROOTS_LEAF];

const QUESTION = `Which folders hold the repositories Myco should capture by itself, such as ~/code?
Separate several with commas. Press Enter for none: each repository then waits in Needs you until you connect it,
or run \`myco member join\` inside it.
Folders:`;
/** Where the folders are chosen once sign-in is over. */
const CHANGE = 'use Change folders on this machine’s page (Settings › People and machines), or run `myco setup --capture-folder <folder>`';

/** Why these are not folders a machine captures under, by the rules its page applies, or null where they are. */
export function captureFoldersRefusal(folders: readonly string[]): string | null {
  if (folders.length > maxItems) return `expected at most ${maxItems} folders, got ${folders.length}`;
  for (const folder of folders) {
    const refusal = folder.length > maxChars ? `expected at most ${maxChars} characters in a folder, got ${folder.length}` : captureFolderRefusal(folder);
    if (refusal !== null) return refusal;
  }
  return null;
}

/** The two flags every sign-in command takes for the answer: a folder each time, or none. */
export const CAPTURE_FOLDER_FLAG = '--capture-folder';
export const NO_CAPTURE_FOLDERS_FLAG = '--no-capture-folders';

/** Adds one flag's folder to the answer, or says why it cannot be: an answer is folders or none, never both. */
export function flaggedFolders(held: readonly string[] | undefined, folder: string | null): { folders: string[] } | { refusal: string } {
  if (held !== undefined && (folder === null || held.length === 0)) return { refusal: `${CAPTURE_FOLDER_FLAG} and ${NO_CAPTURE_FOLDERS_FLAG} cannot be combined, and none is said once` };
  const folders = folder === null ? [] : [...new Set([...held ?? [], folder.trim()])];
  const refusal = captureFoldersRefusal(folders);
  return refusal === null ? { folders } : { refusal: `${CAPTURE_FOLDER_FLAG}: ${refusal}` };
}

/** The folders a person types, asked again with the reason while they are refused; null where nobody answers. */
async function askFolders(ask: Ask, out: (line: string) => void): Promise<string[] | null> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const answer = await ask(`${QUESTION} `);
    if (answer === null) return null;
    const folders = [...new Set(answer.split(',').map(folder => folder.trim()).filter(folder => folder !== ''))];
    const refusal = folders.length === 0 && answer.trim() !== '' ? 'expected a folder' : captureFoldersRefusal(folders);
    if (refusal === null) return folders;
    out(`  Those folders can’t be used: ${refusal}.`);
  }
  return null;
}

/**
 * Settle which folders this machine captures under as it signs in: the answer it was given, or the one a person gives
 * where the Deployment says nobody has. A Deployment that says nothing of it is asked nothing, and its value stands. The
 * answer is the machine's own setting on that Deployment; where it cannot be saved, the sign-in stands and says so.
 */
export async function settleCaptureFolders(serverUrl: string, opts: {
  mycoHome: string; fetch?: FetchLike; now?: () => number; ask: Ask | null; folders?: readonly string[]; stdout: (line: string) => void;
}): Promise<void> {
  const { mycoHome, stdout: out } = opts;
  const membership = readDeploymentMembership(serverUrl, mycoHome);
  if (membership === null) return;
  const settings = await readMachineSettings(membership, { mycoHome, fetch: opts.fetch });
  const unanswered = settings?.unanswered.includes(AUTO_JOIN_ROOTS_LEAF) === true;
  const folders = opts.folders ?? (unanswered && opts.ask !== null ? await askFolders(opts.ask, out) : null);
  if (folders === null) return;
  const opened = await openDeploymentRequests('registry', { mycoHome, fetch: opts.fetch, now: opts.now }, serverUrl);
  const saved = opened.ok ? await opened.value.post(CAPTURE_FOLDERS_PATH, { folders: [...folders] }) : opened;
  if (!saved.ok) {
    out(`  The folders were not saved (${saved.error.message.replace(/\.$/, '')}). To save them, ${CHANGE}.`);
    return;
  }
  // Saving may have renewed the credential, so the settings are read back with the one held now.
  await seedMachineSettings(readDeploymentMembership(serverUrl, mycoHome) ?? membership, { mycoHome, fetch: opts.fetch });
}

/** What this machine captures by itself, as the Deployment last said, and how to change it. */
export function captureFoldersWords(serverUrl: string, mycoHome: string): string {
  const { foldersKnown, autoJoinRoots } = machineAutoJoinLeaves(serverUrl, mycoHome);
  if (!foldersKnown) return `The folders this machine captures by itself could not be read from ${serverUrl}. Until they are, each repository waits, or run \`myco member join\` inside it.`;
  return autoJoinRoots.length > 0
    ? `A git repository under ${autoJoinRoots.join(', ')} is captured by itself the first time an agent works in it, and so is a clone of a repository with a Project you are in, wherever it is. To keep one out, run \`myco member leave\` in it first.`
    : `This machine captures a repository by itself only where you are in its Project. Any other waits in Needs you until you connect it, or run \`myco member join\` inside it. To name folders it should capture, ${CHANGE}.`;
}
