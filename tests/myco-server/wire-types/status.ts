/**
 * The server's status, its Projects and runners, and the signed-in account match what the server answers.
 *
 * The dashboard declares these in `lib/wire.ts`.
 * The assertions are types: `npm run typecheck:tests` fails when a shape drifts.
 */
import type { accountOperations } from '../../../packages/myco-server/src/auth/account.ts';
import type { deploymentSummaries } from '../../../packages/myco-server/src/core/deployment-summaries.ts';
import type * as Ui from '../../../packages/myco-server/ui/src/lib/wire.ts';

declare const status: Awaited<ReturnType<typeof deploymentSummaries.status>>;
declare const fleet: Awaited<ReturnType<typeof deploymentSummaries.fleet>>;
declare const me: Awaited<ReturnType<typeof accountOperations.me>>;
declare const projects: Awaited<ReturnType<typeof deploymentSummaries.projects>>;

export const READS = () => [
  status satisfies Ui.StatusResponse,
  { projects } satisfies Ui.ProjectsResponse,
  fleet satisfies Ui.FleetAnswer,
  me satisfies Ui.Me,
];
