/**
 * Git remotes as Project names: the middle leg of Project Resolution.
 *
 * A tool call names its Project by a portable Project id or by the repository's
 * git remote. An id is the Project itself; a remote is a name a Project answers
 * to, and this module owns the mapping.
 *
 * **Normalization is what makes one repository one name.** The same repository
 * is written five ways — `git@host:owner/repo.git`, `ssh://git@host/owner/repo`,
 * `https://host/owner/repo.git`, with a port, with credentials — and all five
 * name one Project. GitHub's two hosts and ASCII path case share one name in
 * Project storage. On other hosts, the repository path retains its case.
 *
 * **Different remotes never merge.** `remote` is the primary key, so one remote
 * names at most one Project by the shape of the table rather than by a rule a
 * writer has to keep. A remote already bound stays bound: a second Project
 * claiming it is dropped, and the ignored write is emitted so the collision is
 * visible in Deployment telemetry.
 */
import type { RelationalStore } from './adapters.js';
import { emit } from '../telemetry.js';
import { bindRemote, remoteProjectId } from '../db/storage/project-remotes.js';

/** The Project a remote names, or null where no Project has claimed it. */
export async function projectForRemote(db: RelationalStore, remote: string): Promise<string | null> {
  return remoteProjectId(db, remote);
}

/**
 * Binds a remote to a Project the first time it is seen, and answers whether
 * this call is what bound it.
 *
 * A remote another Project already holds is left alone and answered false. The
 * caller is not told, and the ignored write is emitted: a member whose
 * repository resolves to someone else's Project is a real misconfiguration, and
 * a silent drop is how it would stay invisible. `boundBy` is the member the remote came from.
 */
export async function recordProjectRemote(db: RelationalStore, projectId: string, remote: string, now: number, boundBy: string | null): Promise<boolean> {
  const bound = await bindRemote(db, remote, projectId, now, boundBy);
  if (!bound) emit({ kind: 'remote_bound', remote, projectId, status: 'held' });
  return bound;
}
