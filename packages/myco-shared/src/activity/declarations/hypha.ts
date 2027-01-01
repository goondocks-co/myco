import type { ToolDeclaration } from '../contract.js';

export const HYPHA: ToolDeclaration = {
  id: 'hypha', name: 'Hypha', servers: ['hypha'],
  actions: {
    create_task: 'Gave out work', wait_task: 'Waited for work', get_task: 'Looked at a task', claim: 'Took on work', post: 'Reported progress',
    complete: 'Finished work', decline: 'Turned work down', handoff: 'Handed work on',
    message: 'Sent a message', conversation: 'Read a conversation', inbox: 'Read its inbox',
    ask_human: 'Asked a person', call_person: 'Called a person', agents: 'Looked who is there', declare: 'Said what it works on',
  },
};
