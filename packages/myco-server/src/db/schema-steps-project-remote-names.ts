import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_PROJECT_REMOTE_NAMES } from './schema-vNEXT-project-remote-names.js';

export const PROJECT_REMOTE_NAMES_STEP: SchemaStep = {
  version: NEXT_PROJECT_REMOTE_NAMES,
  statements: [`UPDATE OR IGNORE project_remotes
    SET remote = 'github.com/' || lower(substr(remote, instr(remote, '/') + 1))
    WHERE (remote >= 'github.com/' AND remote < 'github.com0' AND remote <> lower(remote))
       OR (remote >= 'ssh.github.com/' AND remote < 'ssh.github.com0')`],
  reaches: changing(['project_remotes'], 'The first GitHub binding in storage order takes the canonical name when no row already holds it.'),
};
