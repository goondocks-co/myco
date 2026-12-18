import { type ReactNode } from 'react';
import { ActionLink, TabLinks } from '../../design';
import { CODE_MAP_SUFFIX, KNOWLEDGE_SUFFIX, MEASURES_PATH, PLANS_SUFFIX, projectPath } from '../../routes/nav';
import { PageScope } from '../../routes/scope';
import { useIsAdmin } from '../../hooks/use-me';

/** Knowledge's sections, each at its own address. */
export type KnowledgeSection = 'spores' | 'plans' | 'map';

export interface KnowledgeFrameProps {
  /** The project the page is narrowed to, or null for every project. */
  projectId: string | null;
  section: KnowledgeSection;
  children: ReactNode;
}

const LEDE: Readonly<Record<KnowledgeSection, string>> = {
  spores: 'What Myco learned from your sessions. Each spore is written for your agents in one line.',
  plans: 'The plans your agents wrote, by how far each one got.',
  map: 'Where things live in the project’s code, and the files that carry each area.',
};

/**
 * Knowledge: its title, one line on what the section holds, to an admin a link to whether Myco is helping, and the tabs
 * between spores, plans and, under a project, its code map. The code map is
 * drawn per project, so the page across every project has no such tab.
 */
export function KnowledgeFrame({ projectId, section, children }: KnowledgeFrameProps) {
  const admin = useIsAdmin();
  const base = projectId === null ? '' : projectPath(projectId);
  const tabs = [
    { to: `${base}${KNOWLEDGE_SUFFIX}`, label: 'Spores', active: section === 'spores' },
    { to: `${base}${PLANS_SUFFIX}`, label: 'Plans', active: section === 'plans' },
    ...(projectId === null ? [] : [{ to: `${base}${CODE_MAP_SUFFIX}`, label: 'Code map', active: section === 'map' }]),
  ];
  return (
    <div className="flex w-full flex-col gap-s5" data-knowledge={section}>
      <header className="flex flex-col gap-s2">
        <div className="flex flex-wrap items-center gap-x-s3 gap-y-s2">
          <h1 className="t-display text-ink">Knowledge</h1>
          <PageScope />
        </div>
        <p className="max-w-measure t-body text-muted">{LEDE[section]}</p>
        {admin && <ActionLink to={MEASURES_PATH}>Is Myco helping? →</ActionLink>}
      </header>
      <TabLinks label="Knowledge sections" items={tabs} />
      {children}
    </div>
  );
}
