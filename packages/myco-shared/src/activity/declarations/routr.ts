import type { ToolDeclaration } from '../contract.js';

export const ROUTR: ToolDeclaration = {
  id: 'routr', name: 'routr', commands: ['routr'],
  actions: {
    dispatch: 'Asked for advice', subagent: 'Asked about a subagent', launch: 'Started a worker', wait: 'Waited for a worker', send: 'Wrote to a worker',
    workers: 'Looked at its workers', check: 'Checked a report', record: 'Recorded a judgement', stop: 'Stopped a worker', cleanup: 'Cleaned up after a worker',
    usage: 'Looked at usage', message: 'Sent a message', inbox: 'Read its inbox', ask: 'Asked its lead', team: 'Looked at the team',
  },
};
