import { describe, expect, it } from 'bun:test';
import { MYCO } from '@goondocks/myco-shared/activity/plugins';
import type { PluginManifest } from '@goondocks/myco-shared/activity/contract';
import hypha from '../fixtures/plugins/hypha.json';
import routr from '../fixtures/plugins/routr.json';
import { handedWorkOfCall } from '@goondocks/myco-shared/activity/handed-work';
import { readManifest } from '@goondocks/myco-shared/activity/manifest';

const desk = { format: 1, id: 'desk', name: 'Desk', recognise: { servers: ['desk'], commands: ['desk'], operationField: 'do', toolPrefix: 'desk_', toolCommand: { words: 'call', input: '--with', valued: ['--with'] } },
  show: { actions: { desk_open: 'Opened the desk', 'desk_note:add': 'Added a note', 'close all': 'Closed everything' } },
  lineage: { handedWork: { gave: [{ action: 'desk_note:add', exchange: 'answer.note.key', title: 'asked.text' }], took: [{ action: 'desk_open', exchange: 'asked.key' }, { started: 'desk.note' }] } } };
const { lineage: _lineage, ...alone } = desk;
const handing = (gave: unknown, took: unknown = desk.lineage.handedWork.took) => ({ ...desk, lineage: { handedWork: { gave: [gave], took } } });
const problems = (file: unknown, text = JSON.stringify(file)): string[] => {
  const read = readManifest(text, [MYCO, hypha]);
  return 'problems' in read ? read.problems : [];
};

describe('a plugin’s manifest', () => {
  it('is read when it is understood in full', () => {
    for (const plugin of [desk, hypha, routr]) expect(readManifest(JSON.stringify(plugin), [MYCO])).toEqual({ plugin });
  });

  // Where the fault is, as its author finds it in the file.
  it.each<[string, unknown, string[]]>([
    ['a field Myco does not know', { ...desk, recognise: { ...desk.recognise, server: 'desk' } }, ['recognise']],
    ['another version, or messages marked some other way', { ...desk, format: 2, messages: 'desk-note' }, ['format', 'messages']],
    ['messages in tags that are another plugin’s, or an agent’s own', { ...desk, messages: { tag: 'hypha-message', person: { attribute: 'by', is: 'owner' }, sender: 'by', question: { tag: 'task-notification', key: 'note' } } },
      ['messages.question.tag', 'messages.tag']],
    ['nothing to know it by', { ...alone, recognise: {}, show: {} }, ['recognise']],
    ['an id or a name the page can not hold', { ...alone, id: 'failed', name: 'De\nsk' }, ['id', 'name']],
    ['a field that says nothing alone', { ...alone, recognise: { commands: ['desk'], toolPrefix: 'desk_' }, show: {} }, ['recognise.toolPrefix']],
    ['actions without words or with a wrong name', { ...alone, show: { actions: { open: '', '__proto__x': 'X', 'a:b:c': 'Y', close: 'x'.repeat(61) } } },
      ['show.actions.open', 'show.actions.__proto__x', 'show.actions.a:b:c', 'show.actions.close']],
    ['evidence it can not find, or that is not its own', handing({ action: 'desk_shut', exchange: 'note.key' }, [{ started: 'gen_ai.conversation.id' }, { action: 'desk_open', exchange: 'answer.key', when: 'x' }]),
      ['lineage.handedWork.gave.0.action', 'lineage.handedWork.gave.0.exchange', 'lineage.handedWork.took.0.started', 'lineage.handedWork.took.1']],
    ['evidence of an action it does not declare, or of another tool’s member', handing({ action: 'desk_shut', exchange: 'answer.key' }, [{ started: 'gen_ai.conversation.id' }]),
      ['lineage.handedWork.gave.0.action', 'lineage.handedWork.took.0.started']],
    ['evidence of a program’s calls', { ...desk, recognise: { commands: ['desk'] } }, ['lineage', 'show.actions.desk_note:add']],
    ['names no harness can spell, or that Myco keeps no more than a part of', { ...alone, recognise: { servers: ['my__desk'], toolPrefix: '_desk' }, show: { actions: { ['x'.repeat(70)]: 'X', a__b: 'Y' } } },
      ['recognise.servers.0', 'recognise.toolPrefix', `show.actions.${'x'.repeat(70)}`, 'show.actions.a__b']],
    ['an operation no argument names', { ...alone, recognise: { commands: ['desk'] } }, ['show.actions.desk_note:add']],
    ['a command as evidence, or a side left out', handing({ action: 'close all', exchange: 'answer.key' }, null), ['lineage.handedWork.gave.0.action', 'lineage.handedWork.took']],
    ['a tool without the beginning all its names have', { ...desk, show: { actions: { ...desk.show.actions, open: 'Opened' } }, lineage: { handedWork: { gave: [{ action: 'open', exchange: 'asked.key' }], took: [{ started: 'desk.note' }] } } }, ['lineage.handedWork.gave.0.action']],
    ['a command without a program', { ...alone, recognise: { servers: ['desk'] }, show: { actions: { 'desk open': 'Opened' } } }, ['show.actions.desk open']],
    ['faults of several kinds, all at once', { ...alone, name: 7, recognise: { servers: ['hypha'] }, show: { actions: { 'a:b': 'X', ok: '' } }, lineage: { handedWork: { gave: 3, took: [{ action: 'no', exchange: 'answer.key' }] } } },
      ['lineage.handedWork.gave', 'lineage.handedWork.took.0.action', 'name', 'recognise.servers', 'show.actions.a:b', 'show.actions.ok']],
    ['what another tool has', { ...alone, recognise: { servers: ['hypha'], commands: ['myco'], toolPrefix: 'myco_plans' }, show: {} }, ['recognise.servers', 'recognise.commands', 'recognise.toolPrefix']],
  ])('is refused for %s, and says where', (_, file, places) => {
    expect(problems(file).map((problem) => problem.split(': ')[0]!).sort()).toEqual([...places].sort());
  });

  it('is refused when it is no JSON, or too large', () => {
    for (const text of ['{', '[]', 'null', JSON.stringify({ ...desk, name: 'x'.repeat(70_000) })]) expect(problems(null, text)).toHaveLength(1);
  });
});

describe('what a call proves', () => {
  const tool = (exchange: string): PluginManifest => ({ ...desk, recognise: { servers: ['desk'] }, show: { actions: { open: 'Opened', take: 'Took' } },
    lineage: { handedWork: { gave: [{ action: 'open', exchange, title: 'asked.text' }], took: [{ action: 'take', exchange }] } } });
  const KEY = '7f9c2ba4-e88f-4d2c-9a51-3f0f4b7c6d10', said = (exchange: string, output: unknown, input: unknown = { key: KEY, text: `One\n${'two '.repeat(9)}` }) =>
    handedWorkOfCall('mcp__desk__open', input, output, [tool(exchange)]).map((one) => [one.kind, one.exchange, one.title]);

  it('is found where the file says, in what was asked or answered, however the answer is wrapped', () => {
    const proven = [['gave_work', KEY, 'One']], text = (value: string) => ({ type: 'text', text: value });
    expect(said('asked.key', 'Opened.')).toEqual(proven);
    expect(said('answer.result.key', { result: { key: KEY } })).toEqual(proven);
    expect(said('answer.key', { result: 'ok', key: KEY })).toEqual(proven);
    expect(said('answer.key', [text('Done'), text(JSON.stringify({ key: KEY }))])).toEqual(proven);
    expect(said('answer.key', { structuredContent: { key: KEY }, content: [text('Done')] })).toEqual(proven);
  });

  it('is nothing of a call without an answer, one that failed, or a value of another kind', () => {
    const sent = (text: string) => ({ type: 'text', text });
    for (const [path, output] of [['asked.key', { jsonrpc: '2.0', id: 1, error: { code: 1 } }], ['asked.key', '{"ok":false,"why":"no su'], ['asked.key', [sent('{"isError":tr')]], ['asked.key', ''],
      ['answer.key', [sent(JSON.stringify({ key: KEY })), sent('{"ok":false}')]], ['asked.key', undefined], ['asked.key', [sent('{"isError":true}')]], ['asked.key', { structuredContent: { key: KEY }, content: [sent('{"ok":false}')] }], ['answer.key', { structuredContent: { key: KEY, is_error: true } }], ['asked.key', { isError: true }], ['answer.key', { key: 12 }], ['answer.key', { key: [KEY] }], ['answer.key.length', { key: KEY }], ['answer.constructor.name', {}], ['answer.key', { key: `https://desk.example/${KEY}` }]] as const) {
      expect(said(path, output)).toEqual([]);
    }
  });
});
