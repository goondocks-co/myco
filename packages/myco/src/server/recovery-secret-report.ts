import { harnessesReading, SECRET_SLOTS, type SecretSlot } from '@goondocks/myco-shared/secret-slots';
import { AGENTS_PLACE } from '@goondocks/myco-shared/run-holds';
import type { RecoveryCredential } from '@goondocks/myco-server/recovery';

const CONNECTIONS_PLACE = 'Settings → Connections';
/** What a login given for an agent is sealed under, before its id. */
const LOGIN_PREFIX = 'login:';

/** Where a slot's key is entered: for agent work beside the agents, where it is tested, and for anything else with the other keys. */
function slotPlace({ name, alsoUsedFor }: SecretSlot, agentWork: boolean | undefined): string | null {
  const forAgents = agentWork ?? harnessesReading(name).length > 0;
  if (alsoUsedFor === null) return forAgents ? AGENTS_PLACE : null;
  return forAgents ? `${AGENTS_PLACE} for agent work, and ${CONNECTIONS_PLACE} for ${alsoUsedFor}` : CONNECTIONS_PLACE;
}

function line({ name, login, agentWork }: RecoveryCredential): string {
  const slot = SECRET_SLOTS.find(known => known.name === name);
  const label = slot?.label ?? login ?? (name.startsWith(LOGIN_PREFIX) ? 'A login for an agent' : 'Unused stored credential');
  const place = slot !== undefined ? slotPlace(slot, agentWork) : name.startsWith(LOGIN_PREFIX) && agentWork !== false ? AGENTS_PLACE : null;
  return place === null ? `  ${label}: no re-entry is needed.` : `  ${label}: ${place}`;
}

/** Names and re-entry locations for credentials omitted from a recovered Deployment. */
export const recoveryCredentialLines = (credentials: readonly RecoveryCredential[]): string[] =>
  ['Stored credentials must be entered again:', ...(credentials.length === 0 ? ['  None were stored.'] : credentials.map(line))];
