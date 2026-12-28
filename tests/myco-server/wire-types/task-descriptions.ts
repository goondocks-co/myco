/** A task's description as the dashboard declares it matches the server's; `npm run typecheck:tests` fails when either drifts. */
import type { TaskDescription as ServerDescription } from '@myco-server-worker/read/task-descriptions.js';
import type { TaskDescription as DashboardDescription } from '../../../packages/myco-server/ui/src/features/tasks/wire';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
export const SAME: Equal<ServerDescription, DashboardDescription> = true;
