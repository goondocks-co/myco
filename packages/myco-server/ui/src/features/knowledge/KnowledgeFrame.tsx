import { type ReactNode } from 'react';
import { ActionLink, TabLinks } from '../../design';
import { CODE_MAP_SUFFIX, KNOWLEDGE_SUFFIX, MEASURES_PATH, PLANS_SUFFIX, projectPath, SEARCH_CHECK_SUFFIX } from '../../routes/nav';
import { PageHeader } from '../admin/AdminFrame';
import { useIsAdmin } from '../../hooks/use-me';

/** Knowledge's sections, each at its own address. */
export type KnowledgeSection = 'spores' | 'plans' | 'map' | 'check';

export interface KnowledgeFrameProps {
  /** The project the page is narrowed to, or null for every project. */
  projectId: string | null;
  projectName: (projectId: string) => string | null;
  section: KnowledgeSection;
  children: ReactNode;
}

/** What a section holds; `where` names the project the page is narrowed to. */
const LEDE: Readonly<Record<KnowledgeSection, (where: string) => string>> = {
  spores: (where) => `What Myco learned from your sessions${where}. Each spore is written for your agents in one line.`,
  plans: (where) => `The plans your agents wrote${where}, by how far each one got.`,
  map: (where) => `Where things live in the code${where}, and the files that carry each area.`,
  check: (where) => `Questions with a known answer${where}. Myco asks search each one once a day.`,
};

/**
 * Knowledge: its title, one line on what the section holds, to an admin a link to whether Myco is helping, and the tabs
 * between spores, plans and, under a project, its code map and search check. Both are
 * of one project, so the page across every project has no such tabs.
 */
export function KnowledgeFrame({ projectId, projectName, section, children }: KnowledgeFrameProps) {
  const admin = useIsAdmin();
  const base = projectId === null ? '' : projectPath(projectId);
  const tabs = [
    { to: `${base}${KNOWLEDGE_SUFFIX}`, label: 'Spores', active: section === 'spores' },
    { to: `${base}${PLANS_SUFFIX}`, label: 'Plans', active: section === 'plans' },
    ...(projectId === null ? [] : [
      { to: `${base}${CODE_MAP_SUFFIX}`, label: 'Code map', active: section === 'map' },
      { to: `${base}${SEARCH_CHECK_SUFFIX}`, label: 'Search check', active: section === 'check' },
    ]),
  ];
  return (
    <div className="flex w-full flex-col gap-s5" data-knowledge={section}>
      <PageHeader
        title="Knowledge"
        scope="project"
        tabs={<TabLinks label="Knowledge sections" items={tabs} />}
        lede={LEDE[section](projectId === null ? '' : ` in ${projectName(projectId) ?? 'this project'}`)}
        actions={admin ? <ActionLink to={MEASURES_PATH}>Is Myco helping? →</ActionLink> : undefined}
      />
      {children}
    </div>
  );
}
