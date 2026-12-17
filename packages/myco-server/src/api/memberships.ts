import { PROJECT_MEMBER_REFUSALS, projectMemberRefusal, type ProjectMemberRefusal } from '@goondocks/myco-shared/vocabulary';
import { administration, credentialAdministration } from '../auth/operation-handler.js';
import { refusedFields } from '../auth/members.js';
import { ok, type DecodedBody } from './scope.js';

/** Both addresses reach the same operation and differ only in their envelope. */
interface Envelope { answer: (result: object) => Response; refuse: (code: ProjectMemberRefusal) => Response }
const dashboard: Envelope = {
  answer: ok,
  refuse: code => Response.json({ error: code, reason: PROJECT_MEMBER_REFUSALS[code] }, { status: code === projectMemberRefusal.key.bad_request ? 400 : 409 }),
};
const wire: Envelope = {
  answer: result => Response.json({ persisted: true, ...result }),
  refuse: code => Response.json({ persisted: false, code, reason: PROJECT_MEMBER_REFUSALS[code] }),
};

/** The path names the Project and the person, and the server reads the rest, so the body is the empty object. */
const unstated = ({ refuse }: Envelope) => (body: DecodedBody): undefined | Response =>
  refusedFields(body) === null ? undefined : refuse(projectMemberRefusal.key.bad_request);
const added = ({ answer, refuse }: Envelope) => (result: { membership: object } | { refused: ProjectMemberRefusal }): Response =>
  'refused' in result ? refuse(result.refused) : answer(result);

export const handleAddProjectMember = administration('addProjectMember', unstated(dashboard), added(dashboard));
export const handleCredentialAddProjectMember = credentialAdministration('addProjectMember', unstated(wire), added(wire));
