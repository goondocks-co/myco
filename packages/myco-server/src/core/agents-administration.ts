import type { SaveAgents, StartTest } from '@goondocks/myco-shared/agents-list';
import { readAgentsList } from './agents-overview.js';
import { cancelAgentTest, readAgentTest, startAgentTest } from './agent-tests.js';
import { saveAgents } from './agents-save.js';
import type { ServerAdministrator } from './server-administration.js';

/** Who does Myco's work, as an administrator reads, tests and saves it. */
export const agentsAdministration = {
  agents: ({ env, now }: ServerAdministrator) => readAgentsList(env, now),
  saveAgents: ({ env, memberId, now }: ServerAdministrator, save: SaveAgents) => saveAgents(env, save, memberId, now),
  startAgentTest: ({ env, memberId, now }: ServerAdministrator, asked: StartTest) => startAgentTest(env, asked, memberId, now),
  agentTest: ({ env, now }: ServerAdministrator, { id }: { id: string }) => readAgentTest(env, id, now),
  cancelAgentTest: ({ env, now }: ServerAdministrator, { id }: { id: string }) => cancelAgentTest(env, id, now),
};
