import type { ToolDeclaration } from '../contract.js';

export const MYCO: ToolDeclaration = {
  id: 'myco', name: 'Myco', servers: ['myco'], toolPrefix: 'myco_', operationField: 'op',
  commands: ['myco'], toolCommand: { words: 'tool call', input: '--input', valued: ['--input', '--credential'] },
  actions: {
    myco_search: 'Searched',
    'myco_spores:get': 'Opened a spore', 'myco_spores:list': 'Listed spores', 'myco_spores:save': 'Saved a spore', 'myco_spores:supersede': 'Replaced a spore',
    'myco_spores:consolidate': 'Combined spores', 'myco_spores:obsolete': 'Retired a spore',
    'myco_plans:get': 'Opened a plan', 'myco_plans:list': 'Listed plans', 'myco_plans:save': 'Updated a plan', 'myco_plans:receive': 'Received a handoff',
    'myco_sessions:get': 'Opened a session', 'myco_sessions:list': 'Listed sessions',
    'myco_cortex:instructions': 'Read its instructions', 'myco_cortex:canopy_map': 'Read the code map',
    'myco_outcomes:report': 'Noted what it made', 'myco_agent:runs': 'Looked at Myco’s work', 'myco_agent:run': 'Looked at Myco’s work',
    join: 'Joined a project', doctor: 'Checked Myco', update: 'Updated Myco', 'server update': 'Updated the server',
  },
};
