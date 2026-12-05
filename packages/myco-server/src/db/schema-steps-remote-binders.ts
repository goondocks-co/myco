import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_REMOTE_BINDERS } from './schema-vNEXT-remote-binders.js';

/** The member whose write bound each remote to its Project; remotes bound before this step name none. */
export const REMOTE_BINDER_STEPS: readonly SchemaStep[] = [{
  version: NEXT_REMOTE_BINDERS,
  // The previous release names its columns on every write, so it keeps binding remotes, with no binder.
  statements: ['ALTER TABLE project_remotes ADD COLUMN bound_by TEXT'],
  reaches: changing(['project_remotes'], 'A remote records the member who bound it; earlier remotes record none.'),
}];
