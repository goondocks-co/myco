import { useEffect, useMemo, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { RETURNED_INSTALLATION_PARAM, remoteMatchWords } from '@goondocks/myco-shared/github-app-setup';
import { ActionLink, Button, ErrorState, LoadingState, StatusChip } from '../../../design';
import { useProjects } from '../../../hooks/use-projects';
import { settingsRefusalText, useConnectRemoteProject, useGitHubAppSetup, useRemoteProjects, type RemoteForAdministrator } from '../../../hooks/use-settings';
import { useMemberNames } from '../members';
import { fetchJson, isArchived } from '../../../lib/api';
import { live } from '../../../lib/live';
import { PROJECT_SETTINGS_ANCHORS, PROJECT_SETTINGS_SUFFIX, projectPath } from '../../../routes/nav';
import { AdminSection, RowCard } from '../AdminFrame';
import { ConnectByRemote, GitHubReadRow } from './GitHubApp';

/** Where the list of projects and their repositories sits, where an older link to each project's settings lands. */
export const PROJECTS_ANCHOR = 'projects';
/** How many projects show before "Show all". */
export const PROJECTS_SHOWN = 5;

/** `GET /api/repositories`: one page of live projects' connected repositories, and where the next page starts. */
export interface ProjectRepositoriesPage {
  repositories: Array<{ projectId: string; url: string; branch: string }>;
  cursor: string | null;
}

/** A GitHub repository's address as its owner and name, or the address whole when it is not GitHub's. */
export const repositoryWords = (url: string): string => /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url)?.[1] ?? url;

/** Every live project's connected repository, by project id: each page read in turn until the last. */
function useProjectRepositories() {
  const query = useInfiniteQuery({
    queryKey: ['project-repositories'],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => fetchJson<ProjectRepositoriesPage>(`/api/repositories${pageParam === null ? '' : `?cursor=${encodeURIComponent(pageParam)}`}`, signal),
    getNextPageParam: (last) => last.cursor ?? undefined,
    ...live('still'),
  });
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = query;
  // The list is ordered by activity, not by page, so every page is needed to say whether any shown project is connected.
  useEffect(() => { if (hasNextPage && !isFetchingNextPage && !isError) void fetchNextPage(); }, [hasNextPage, isFetchingNextPage, isError, fetchNextPage]);
  const byProject = useMemo(() => new Map((query.data?.pages ?? []).flatMap((page) => page.repositories).map((row) => [row.projectId, row])), [query.data]);
  return { query, byProject, complete: query.isSuccess && !hasNextPage };
}

/** "Projects and their repositories": every live project, most recently active first, with its repository or Connect. */
function ProjectList() {
  const projects = useProjects();
  const repositories = useProjectRepositories();
  const setup = useGitHubAppSetup();
  const [all, setAll] = useState(false);
  const rows = (projects.data?.projects ?? []).filter((project) => !isArchived(project))
    .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
  const shown = all ? rows : rows.slice(0, PROJECTS_SHOWN);
  const ready = projects.isSuccess && repositories.complete;
  const unconnected = ready && rows.some((row) => !repositories.byProject.has(row.projectId));
  const keyWorks = setup.data?.key.state === 'ready' || setup.data?.key.state === 'permissions_missing';
  const [params] = useSearchParams();
  const returned = params.has(RETURNED_INSTALLATION_PARAM);
  const failed = projects.isError ? projects.error : repositories.query.isError ? repositories.query.error : null;
  return (
    <AdminSection id={PROJECTS_ANCHOR} title="Projects and their repositories" description="Code maps and release tracking read the repository a project is connected to. Each project’s access keys, for agents that read it from outside, are in its settings.">
      {failed !== null && <ErrorState error={failed} onRetry={() => { void projects.refetch(); void repositories.query.refetch(); }} />}
      <RowCard label="Projects and their repositories">
        {failed === null && !ready && <LoadingState label="Reading the projects and their repositories" count={3} />}
        {ready && rows.length === 0 && <p className="px-s4 py-s4 t-small text-muted">No project accepts capture yet.</p>}
        {ready && shown.map((project) => {
          const repository = repositories.byProject.get(project.projectId);
          const settings = projectPath(project.projectId, PROJECT_SETTINGS_SUFFIX);
          return (
            <div key={project.projectId} className="flex flex-col gap-s3 px-s4 py-s4 sm:flex-row sm:items-start sm:justify-between sm:gap-s6" data-project-repository={repository === undefined ? 'none' : 'connected'}>
              <div className="flex min-w-0 flex-col gap-s1">
                <span className="t-body font-medium text-ink break-words">{project.name}</span>
                <span className="t-small text-muted break-words">{repository === undefined ? 'No repository connected' : `${repositoryWords(repository.url)} · ${repository.branch}`}</span>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-s2">
                {repository === undefined
                  ? <><StatusChip tone="warn">Not connected</StatusChip><ActionLink to={`${settings}#${PROJECT_SETTINGS_ANCHORS.repository}`}>Connect</ActionLink></>
                  : <StatusChip tone="ok">Connected</StatusChip>}
                <ActionLink to={`${settings}#${PROJECT_SETTINGS_ANCHORS.accessKeys}`}>Access keys</ActionLink>
              </div>
            </div>
          );
        })}
        {ready && rows.length > PROJECTS_SHOWN && (
          <div className="flex flex-col gap-s3 px-s4 py-s4 sm:flex-row sm:items-center sm:justify-between sm:gap-s6">
            <p className="t-small text-muted">{all ? `All ${rows.length} projects.` : `${rows.length - PROJECTS_SHOWN} more ${rows.length - PROJECTS_SHOWN === 1 ? 'project' : 'projects'}.`}</p>
            <Button className="shrink-0" onClick={() => setAll(!all)}>{all ? 'Show fewer' : 'Show all'}</Button>
          </div>
        )}
      </RowCard>
      {(unconnected || returned) && keyWorks && <ConnectByRemote />}
      {unconnected && keyWorks && <RemotesForAdministrator />}
    </AdminSection>
  );
}

/**
 * Projects with no repository and a GitHub remote no administrator joined from: Myco never connects a Project by such
 * a remote, since a member's remote is a name anyone can type. Each has one Connect, which an administrator presses.
 */
function RemotesForAdministrator() {
  const remotes = useRemoteProjects(true);
  const connect = useConnectRemoteProject();
  const nameOf = useMemberNames();
  const projects = useMemo(() => {
    const byProject = new Map<string, { projectId: string; name: string; rows: RemoteForAdministrator[] }>();
    for (const row of remotes.data?.pages.flatMap((page) => page.remotes) ?? []) {
      const entry = byProject.get(row.projectId) ?? { projectId: row.projectId, name: row.name, rows: [] };
      entry.rows.push(row);
      byProject.set(row.projectId, entry);
    }
    return [...byProject.values()];
  }, [remotes.data]);
  if (remotes.isError) return <ErrorState error={remotes.error} onRetry={() => void remotes.refetch()} />;
  if (projects.length === 0) return null;
  const joinedBy = (boundBy: string | null) => boundBy === null ? 'joined before Myco recorded who joined it' : `joined by ${nameOf(boundBy) ?? 'a member'}`;
  const answer = (projectId: string) => connect.variables === projectId ? connect.data : undefined;
  return (
    <RowCard label="Projects an administrator connects">
      <p className="px-s4 pt-s4 t-small text-muted">These projects were joined from a remote by a member who is not an administrator, and Myco connects no project by such a remote. Connect each one whose repository code tasks should read.</p>
      {projects.map((project) => {
        const result = answer(project.projectId);
        return (
          <div key={project.projectId} className="flex flex-col gap-s2 px-s4 py-s4" data-remote-project={project.projectId}>
            <div className="flex flex-wrap items-center justify-between gap-s3">
              <div className="flex min-w-0 flex-col gap-s1">
                <span className="t-body font-medium text-ink break-words">{project.name}</span>
                {project.rows.map((row) => <span key={row.remote} className="t-small text-muted break-words">{`${row.remote.replace(/^github\.com\//, '')} · ${joinedBy(row.boundBy)}`}</span>)}
              </div>
              {result?.repository == null && <Button className="shrink-0" pending={connect.isPending && connect.variables === project.projectId}
                onClick={() => connect.mutate(project.projectId)}>Connect</Button>}
            </div>
            {connect.variables === project.projectId && connect.error && <p role="alert" className="t-small text-bad">{settingsRefusalText(connect.error)}</p>}
            {result !== undefined && <p role="status" className="t-small">{result.repository === null ? remoteMatchWords(result.match) : `Connected to ${result.match.state === 'readable' ? result.match.fullName : result.repository.url}.`}</p>}
          </div>
        );
      })}
      {remotes.hasNextPage && <div className="px-s4 pb-s4"><Button variant="ghost" pending={remotes.isFetchingNextPage} onClick={() => void remotes.fetchNextPage()}>Show more</Button></div>}
    </RowCard>
  );
}

/** Repositories: which GitHub App reads your repositories and whether it works, then every project with its repository. */
export function Repositories() {
  return (
    <>
      <AdminSection id="what-myco-reads" title="What can Myco read?">
        <RowCard label="What can Myco read?"><GitHubReadRow /></RowCard>
      </AdminSection>
      <ProjectList />
    </>
  );
}
