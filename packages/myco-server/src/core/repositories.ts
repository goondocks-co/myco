import { REMOTE_CONNECTION_ACTOR } from '@goondocks/myco-shared/github-app-setup';
import { repositoryConnection, repositoryDisconnect, saveRepository, removeRepository, type ConnectionAuthor, type ConnectionRow } from '../db/storage/repository-connection.js';
import { repositoryBranch, RepositoryInputError } from '@goondocks/myco-shared/repository';
import type { RelationalStore, ServerEnv } from './adapters.js';
import type { ProjectKey } from '../read/scope.js';
import { githubAppConfigured, githubAppProjects } from './github-app.js';

/** Configured source identity, read from storage alone. */
export async function repositoryIdentity(db: RelationalStore, scope: ProjectKey): Promise<{ url: string; branch: string } | null> {
  const row = await repositoryConnection(db, scope.projectId);
  return row === null ? null : { url: row.url, branch: row.branch };
}

/** Whether a source-reading task can be handed out: a connection is stored and the App key is configured. GitHub is not asked. */
export async function repositoryReady(env: Pick<ServerEnv, 'db' | 'secrets'>, scope: ProjectKey): Promise<'ready' | 'missing' | 'unconfigured'> {
  if (await repositoryConnection(env.db, scope.projectId) === null) return 'missing';
  return githubAppConfigured(env) ? 'ready' : 'unconfigured';
}

export type RepositoryConnection = ConnectionRow;

export interface RepositoryConnectionWrite {
  installationId: number;
  repositoryId: number;
  branch: string;
  revision: string | null;
  /** The repository's full name as GitHub answered when it was found; a repository GitHub now names otherwise is not saved. */
  fullName?: string;
}

export class RepositoryConflictError extends Error {
  constructor() { super('The repository connection changed. Refresh before saving again.'); }
}

/** Myco's connection by a remote met a Project a person disconnected; it stays disconnected until a person connects it. */
export class RepositoryDisconnectedError extends Error {
  constructor() { super('A person disconnected this Project’s repository, so Myco does not reconnect it by itself.'); }
}

/** Myco's connection by a remote whose binder is not an administrator in good standing now; an administrator connects it. */
export class RepositoryNeedsAdministratorError extends Error {
  constructor() { super('The member who joined this Project from its remote is not an administrator, so an administrator connects its repository.'); }
}

/** The single writer of Project repository connections. */
export function projectRepositories(env: Pick<ServerEnv, 'db' | 'secrets' | 'outbound'>) {
  const describe = (projectId: string): Promise<RepositoryConnection | null> => repositoryConnection(env.db, projectId);
  async function write(projectId: string, input: RepositoryConnectionWrite, actor: string, now: number, author: ConnectionAuthor): Promise<RepositoryConnection | null> {
    if (!Number.isSafeInteger(input.installationId) || input.installationId <= 0 || !Number.isSafeInteger(input.repositoryId) || input.repositoryId <= 0) {
      throw new RepositoryInputError('Choose an installed repository: installationId and repositoryId are GitHub’s numeric ids.');
    }
    const branch = repositoryBranch(input.branch);
    const previous = await describe(projectId);
    if ((previous?.revision ?? null) !== input.revision) throw new RepositoryConflictError();
    const repository = await githubAppProjects(env).verify(input.installationId, input.repositoryId);
    if (input.fullName !== undefined && repository.fullName !== input.fullName) throw new RepositoryConflictError();
    const next: ConnectionRow = {
      revision: crypto.randomUUID(), url: repository.url, branch, repositoryId: repository.id, installationId: input.installationId,
      updatedAt: now, updatedBy: actor,
    };
    const outcome = await saveRepository(env.db, projectId, input.revision, next, author);
    if (outcome === 'moved') throw new RepositoryConflictError();
    if (outcome === 'disconnected') throw new RepositoryDisconnectedError();
    if (outcome === 'not_administrator') throw new RepositoryNeedsAdministratorError();
    return describe(projectId);
  }
  return {
    describe,
    /** When a person disconnected the Project, which Myco then leaves disconnected; null when none did or a person connected it since. */
    disconnected: (projectId: string) => repositoryDisconnect(env.db, projectId),
    /** Saves a person's choice once GitHub confirms it through an approved installation; the canonical URL comes from GitHub. */
    save: (projectId: string, input: RepositoryConnectionWrite, actor: string, now: number) => write(projectId, input, actor, now, { kind: 'person' }),
    /**
     * Saves the repository `remote` names with no person choosing: only while an administrator in good standing bound
     * that remote to the Project, no person disconnected the Project, and it is live with the `remotes` the choice read.
     */
    saveByRemote: (projectId: string, remote: string, remotes: readonly string[], input: RepositoryConnectionWrite, now: number) =>
      write(projectId, input, REMOTE_CONNECTION_ACTOR, now, { kind: 'remote', remote, remotes }),
    /** A person's removal: the Project stays disconnected until a person connects it. */
    async remove(projectId: string, revision: string, actor: string, now: number): Promise<void> {
      if (await removeRepository(env.db, projectId, revision, actor, now) !== 'changed') throw new RepositoryConflictError();
    },
  };
}
