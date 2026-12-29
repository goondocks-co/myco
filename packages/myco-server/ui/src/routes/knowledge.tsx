import { knowledgeRoutesPaths, routeGroup } from './declarations';
import { useParams, type RouteObject } from 'react-router-dom';
import { CodeMap } from '../features/knowledge/CodeMap';
import { KnowledgeFrame, type KnowledgeSection } from '../features/knowledge/KnowledgeFrame';
import { PlanPage } from '../features/knowledge/PlanPage';
import { PlansBoard } from '../features/knowledge/PlansBoard';
import { SearchCheck } from '../features/knowledge/SearchCheck';
import { SporeArticle } from '../features/knowledge/SporeArticle';
import { SporeStream } from '../features/knowledge/SporeStream';
import { NotFound } from '../pages/NotFound';
import { useRouteProject } from './route-project';

/**
 * The Knowledge routes: the spore stream and the plans board across every
 * project at `/knowledge` and `/knowledge/plans`, each narrowed to one at
 * `/p/:projectId/knowledge…`, a project's code map and search check, a spore's article and a
 * plan's page. The older Spores and Plans addresses that lead here are in
 * `routes/moved.tsx`.
 */
export const knowledgeRoutes: RouteObject[] = routeGroup(knowledgeRoutesPaths, {
  spores: <KnowledgeRoute section="spores" />,
  plans: <KnowledgeRoute section="plans" />,
  projectSpores: <KnowledgeRoute section="spores" />,
  projectPlans: <KnowledgeRoute section="plans" />,
  map: <KnowledgeRoute section="map" />,
  check: <KnowledgeRoute section="check" />,
  spore: <SporeRoute />,
  plan: <PlanRoute />,
});

function KnowledgeRoute({ section }: { section: KnowledgeSection }) {
  const { projectId, standIn, projectName } = useRouteProject();
  if (standIn !== null) return standIn;
  if ((section === 'map' || section === 'check') && projectId === null) return <NotFound />;
  return (
    <KnowledgeFrame projectId={projectId} projectName={projectName} section={section}>
      {section === 'spores' && <SporeStream key={projectId ?? ''} projectId={projectId} projectName={projectName} />}
      {section === 'plans' && <PlansBoard key={projectId ?? ''} projectId={projectId} projectName={projectName} />}
      {section === 'map' && projectId !== null && <CodeMap projectId={projectId} />}
      {section === 'check' && projectId !== null && <SearchCheck key={projectId} projectId={projectId} />}
    </KnowledgeFrame>
  );
}

function SporeRoute() {
  const { sporeId = '' } = useParams();
  const { projectId, standIn, projectName } = useRouteProject();
  if (standIn !== null) return standIn;
  if (projectId === null) return <NotFound />;
  return <SporeArticle key={`${projectId}/${sporeId}`} projectId={projectId} sporeId={sporeId} projectName={projectName(projectId)} />;
}

function PlanRoute() {
  const { planKey = '' } = useParams();
  const { projectId, standIn, projectName } = useRouteProject();
  if (standIn !== null) return standIn;
  if (projectId === null) return <NotFound />;
  return <PlanPage key={`${projectId}/${planKey}`} projectId={projectId} planKey={planKey} projectName={projectName(projectId)} />;
}
