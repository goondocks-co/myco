import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectRead } from '../auth/operation-handler.js';
import { readCanopyMap } from '../read/canopy.js';

export const handleProjectMap = projectRead(dashboardPolicies.processed, () => undefined,
  ({ db, key }) => () => readCanopyMap(db, key), map => Response.json({ map }));
