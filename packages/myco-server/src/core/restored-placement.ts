import type { RelationalStore } from './adapters.js';
import { credentialPurpose, membershipUpgradeRefusal } from '@goondocks/myco-shared/vocabulary';
import { isSystemMember } from '../auth/member-kind.js';
import { UPGRADE_ACTOR } from '../db/identity/membership-restore.js';
import { inKeyOrder, type ArtifactEvidence, type RestoredEvidence } from '../db/identity/membership-evidence.js';
import { needsPlacement } from '../db/identity/placement-guard.js';
import { MembershipUpgradeRefused, PLACED_SCHEMA } from '../db/identity/project-memberships.js';
import { carriedProjectRemoteNames } from '../db/storage/project-remote-restore.js';

type Row = Record<string, unknown>;
type Artifact = ReadonlyMap<string, Row[]>;

/** Whether an artifact says who is in which Project. One that does not has its people placed from the work it holds. */
export const saysWhoIsWhere = (schemaVersion: number): boolean => schemaVersion >= PLACED_SCHEMA;

const unpurposed = (rows: readonly Row[] = []): Row[] => rows.filter(row => row.purpose == null && row.revoked_at == null && row.used_at == null);

/**
 * Whether an artifact came from a server still to place its people. Once a schema says who is where, only such a server
 * holds a live sign-in or open code that does not say what it is for. Read before the restore ends any of them itself.
 */
export const takenUnplaced = (byTable: Artifact, schemaVersion: number): boolean =>
  saysWhoIsWhere(schemaVersion) && ['member_credentials', 'enrollment_authorities'].some(table => unpurposed(byTable.get(table)).length > 0);

/** Nothing is imported into a server that has not placed its own people, nor from one that had not. */
export async function requirePlaced(db: RelationalStore, sourceUnplaced: boolean): Promise<void> {
  const { membership_server_unplaced: here, membership_export_unplaced: there } = membershipUpgradeRefusal.key;
  if (await needsPlacement(db)) throw new MembershipUpgradeRefused(here);
  if (sourceUnplaced) throw new MembershipUpgradeRefused(there);
}

/**
 * A person's sign-ins and open codes issued without a purpose arrive ended: nobody signs in with one once people are
 * placed. A run's sign-in arrives with its purpose. Answers the ids of what it ended.
 */
export function endUnpurposed(byTable: Artifact, at: number): RestoredEvidence['ended'] {
  const end = (rows: readonly Row[]) => {
    const live = unpurposed(rows);
    for (const row of live) Object.assign(row, { revoked_at: at, revoked_by: UPGRADE_ACTOR });
    return JSON.stringify(live.map(row => row.id));
  };
  const credentials = byTable.get('member_credentials') ?? [], runs = credentials.filter(row => isSystemMember(String(row.member_id)));
  for (const row of runs) row.purpose ??= credentialPurpose.key.run;
  return [end(credentials), end(byTable.get('enrollment_authorities') ?? [])];
}

/** The members as their own server held them, read before another server's are held here. */
export const originalMembers = (byTable: Artifact): RestoredEvidence['members'] =>
  new Map((byTable.get('members') ?? []).map(row => [String(row.id), { ...row }]));

/** What an artifact's own rows say of who worked where, under the keys those rows have once restored. */
export function restoredEvidence(byTable: Artifact, members: RestoredEvidence['members'],
  { schemaVersion, ...named }: Pick<RestoredEvidence, 'schemaVersion' | 'artifactHash' | 'foreign' | 'ended'>): RestoredEvidence {
  const by = (table: string, key: string) => new Map((byTable.get(table) ?? []).map(row => [String(row[key]), row]));
  const remotes = byTable.get('project_remotes') ?? [], names = carriedProjectRemoteNames(remotes, schemaVersion);
  const rows: Record<ArtifactEvidence, readonly Row[]> = {
    sessions: byTable.get('sessions') ?? [], spores: byTable.get('spores') ?? [], plans: byTable.get('plans') ?? [],
    project_remotes: remotes.map(row => ({ ...row, remote: names.get(String(row.remote)) ?? row.remote })),
  };
  return { schemaVersion, ...named, members, projects: by('projects', 'project_id'), credentials: by('member_credentials', 'id'),
    raw: by('raw_credentials', 'token_id'),
    inserted: new Map((Object.keys(rows) as (keyof typeof rows)[]).map(table => [table, inKeyOrder(table, rows[table])])) };
}
