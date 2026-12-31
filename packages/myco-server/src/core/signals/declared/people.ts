import { membershipUpgradePhase } from '@goondocks/myco-shared/vocabulary';
import { heldPeople } from '../../../db/identity/held-people.js';
import { membersInNoProject, placementSummary } from '../../../db/identity/placement-review.js';
import { memberNamingFailures } from '../../../db/meta/member-naming-failure.js';
import type { Declared } from '../contract.js';
import { addPerson } from '../repairs.js';

/** How many of the people in no project an answer names. */
const NAMED_MAX = 100;

/** People and the projects they are in. */
export const PEOPLE_SIGNALS: Declared<'member_naming_failed' | 'people_placed' | 'people_in_no_project' | 'person_held'> = {
  member_naming_failed: {
    about: [],
    async check({ env }) {
      const page = await memberNamingFailures(env.db);
      return page.members.length === 0 ? [] : [page];
    },
    affects: null, tone: 'warn',
    // Each sign-in saves the name again.
    repair: { goesOn: () => true },
  },
  /** The server placed people in projects and no administrator has said that is reviewed. */
  people_placed: {
    about: ['generation'],
    async check({ env }) {
      const { phase, dismissedAt, generation, people, projects, unresolved, endedSignIns, endedCodes } = await placementSummary(env.db);
      return phase !== membershipUpgradePhase.key.complete || dismissedAt !== null ? []
        : [{ generation, people, projects, unresolved, endedSignIns, endedCodes }];
    },
    affects: null, tone: 'info',
  },
  people_in_no_project: {
    about: [], keeps: ['people', 'memberIds'],
    async check({ env, now }) {
      const memberIds = await membersInNoProject(env.db, now);
      return memberIds.length === 0 ? [] : [{ people: memberIds.length, memberIds: memberIds.slice(0, NAMED_MAX) }];
    },
    affects: null, tone: 'warn',
    step: 'add_to_project',
    // Who is new can be told only where everybody was named.
    leave: { worse: ({ people, memberIds }, was) => people > was.people! || (was.people! <= NAMED_MAX && memberIds.some((id) => !was.memberIds!.includes(id))) },
  },
  /** A person's machine holds work for a Project they are not in, and nobody has added them or dismissed it. */
  person_held: {
    about: ['memberId', 'projectId'], keeps: ['since'],
    check: ({ env, now }) => heldPeople(env.db, now),
    affects: null, tone: 'warn',
    step: 'add_to_project',
    approve: { repair: addPerson },
    leave: { worse: ({ since }, was) => since > was.since! },
  },
};
