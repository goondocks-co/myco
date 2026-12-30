import { membershipUpgradePhase } from '@goondocks/myco-shared/vocabulary';
import { heldPeople } from '../../../db/identity/held-people.js';
import { membersInNoProject, placementSummary } from '../../../db/identity/placement-review.js';
import { memberNamingFailures } from '../../../db/meta/member-naming-failure.js';
import type { Declared } from '../contract.js';

/** People and the projects they are in. */
export const PEOPLE_SIGNALS: Declared<'member_naming_failed' | 'people_placed' | 'people_in_no_project' | 'person_held'> = {
  member_naming_failed: {
    async check({ env }) {
      const page = await memberNamingFailures(env.db);
      return page.members.length === 0 ? [] : [page];
    },
    affects: null, tone: 'warn',
    // Each sign-in saves the name again.
    repair: { tried: ({ members }) => ({ tries: members[0]!.failures, since: null }), limit: 'never' },
  },
  /** The server placed people in projects and no administrator has said that is reviewed. */
  people_placed: {
    async check({ env }) {
      const { phase, dismissedAt, generation, people, projects, unresolved, endedSignIns, endedCodes } = await placementSummary(env.db);
      return phase !== membershipUpgradePhase.key.complete || dismissedAt !== null ? []
        : [{ generation, people, projects, unresolved, endedSignIns, endedCodes }];
    },
    affects: null, tone: 'info',
  },
  people_in_no_project: {
    async check({ env, now }) {
      const people = await membersInNoProject(env.db, now);
      return people === 0 ? [] : [{ people }];
    },
    affects: null, tone: 'warn',
    step: 'add_to_project',
  },
  /** A person's machine holds work for a Project they are not in, and nobody has added them or dismissed it. */
  person_held: {
    check: ({ env, now }) => heldPeople(env.db, now),
    affects: null, tone: 'warn',
    step: 'add_to_project',
  },
};
