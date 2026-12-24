import type { RelationalStore } from '../../core/adapters.js';
import { commit, read, write } from '../index.js';
import { HELD } from './secret-rows.js';

/** A stored value a recovery leaves out: what it was sealed under, and what its owner needs to give it again. */
export interface RecoveryCredential {
  name: string;
  /** The owner's name for the login it is the value of; absent where it is none's, or where that is not known. */
  login?: string;
  /** Whether a list of agents used it; absent where that is not known. */
  agentWork?: boolean;
}

const descriptions = read<[], { name: string; login: string | null; agentWork: number }>({
  name: 'settings.recoveredCredentialDescriptions',
  sql: `SELECT k.name,l.name AS login,EXISTS (SELECT 1 FROM work_entries e WHERE e.login_id=l.id AND e.removed_at IS NULL) AS agentWork
    FROM deployment_secrets k LEFT JOIN logins l ON l.sealed_name=k.name WHERE NOT ${HELD('k.name')} ORDER BY k.name`,
});
const discard = write<[], { name: string }>({
  name: 'settings.discardRecoveredCredentials',
  sql: 'DELETE FROM deployment_secrets RETURNING name',
});
const discardLogins = write<[]>({ name: 'settings.discardRecoveredLogins', sql: 'DELETE FROM logins' });

/** Describe the recorded credential references and remove their sealed rows, and every login, in the unpublished recovery copy. */
export async function discardRecoveredCredentials(db: RelationalStore): Promise<RecoveryCredential[]> {
  const [described] = await commit(db, descriptions.bind(), discard.bind(), discardLogins.bind());
  return described.results.map(({ name, login, agentWork }) => ({ name, ...(login === null ? {} : { login }), agentWork: agentWork === 1 }));
}
