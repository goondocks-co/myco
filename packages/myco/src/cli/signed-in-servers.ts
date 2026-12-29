/**
 * Every server this home is signed in to, in a person's words: whether each sign-in still works, which repositories send
 * there, and which one new repositories join. Only a person at a terminal is told: an agent working for one server reads
 * nothing here of what sends to another.
 */
import { count } from '@goondocks/myco-shared/count-words';
import { folderWords } from '../symbionts/settings-folders.js';
import { readDefaultDeployment } from '../member/default-deployment.js';
import { deliveryNotice } from '../member/delivery-notice.js';
import { deploymentUrl, listDeploymentMemberships, listRegistryEntriesResult } from '../member/registry.js';
import { personReads } from './left-behind.js';

type Reader = Parameters<typeof personReads>[0];

const UNREAD = 'some connections on this computer can’t be read, so more may send here';

/** How many repositories one server's line names before it counts the rest. */
const NAMED_REPOSITORIES = 5;

/** The connected repositories that send to a server, as a person reads their folders, and whether every record of one could be read. */
function repositoriesOn(serverUrl: string, mycoHome: string): { folders: string[]; complete: boolean } {
  const server = deploymentUrl(serverUrl), held = listRegistryEntriesResult(mycoHome);
  const folders = held.entries.filter((entry) => deploymentUrl(entry.serverUrl) === server).map((entry) => folderWords(entry.displayRoot ?? entry.root)).sort();
  return { folders, complete: held.readable && held.unavailableEntries === 0 && !held.conflicts?.length };
}

const named = (folders: readonly string[]): string => folders.length > NAMED_REPOSITORIES
  ? `${folders.slice(0, NAMED_REPOSITORIES).join(', ')} and ${folders.length - NAMED_REPOSITORIES} more` : folders.join(', ');

/** One line for each server, below a line that counts them; nothing where this home is signed in to one or none. */
export function signedInServerLines(mycoHome: string, now: number, reader: Reader): string[] {
  const memberships = personReads(reader) ? listDeploymentMemberships(mycoHome) : [];
  if (memberships.length < 2) return [];
  const joined = readDefaultDeployment(mycoHome)?.serverUrl;
  return [`This computer is signed in to ${memberships.length} servers. Each repository sends to one of them:`, ...memberships.map((membership) => {
    const server = deploymentUrl(membership.serverUrl), { folders, complete } = repositoriesOn(server, mycoHome);
    return `  ${server}: ${[
      ...(deliveryNotice(membership, now) === null ? [] : [`needs a new sign-in (\`myco login ${server}\`)`]),
      folders.length === 0 ? complete ? 'no repository yet' : 'no repository found' : `${count(folders.length, 'repository', 'repositories')} (${named(folders)})`,
      ...(complete ? [] : [UNREAD]),
      ...(joined !== undefined && deploymentUrl(joined) === server ? ['new repositories join this one'] : []),
    ].join('; ')}`;
  })];
}

/** Which repositories a server that takes nothing is about, where this home is signed in to others too; else nothing. */
export function onlyTheseRepositories(serverUrl: string, mycoHome: string, reader: Reader): string {
  if (!personReads(reader) || listDeploymentMemberships(mycoHome).length < 2) return '';
  const { folders, complete } = repositoriesOn(serverUrl, mycoHome);
  if (!complete) return folders.length === 0 ? '' : ` This is about ${named(folders)}; ${UNREAD}.`;
  return folders.length === 0 ? ' No repository here sends to it.' : ` This is only about ${named(folders)}.`;
}
