import { describe, expect, it } from 'bun:test';
import { DECLARATIONS } from '@goondocks/myco-shared/activity/declarations';
import { STARTED_MEMBERS } from '@goondocks/myco-shared/activity/exchange';
import { readToolFile } from '@goondocks/myco-shared/activity/tool-file';

const desk = { format: 1, id: 'desk', name: 'Desk', recognise: { servers: ['desk'], commands: ['desk'], operationField: 'do', toolPrefix: 'desk_', toolCommand: { words: 'call', input: '--with', valued: ['--with'] } },
  show: { actions: { desk_open: 'Opened the desk', 'desk_note:add': 'Added a note', 'close all': 'Closed everything' } },
  lineage: { handedWork: { gave: [{ action: 'desk_note:add', exchange: 'answer.note.key', title: 'asked.text' }], took: [{ action: 'desk_open', exchange: 'asked.key' }, { started: 'desk.note' }] } } };
const { lineage: _lineage, ...alone } = desk;
const handing = (gave: unknown, took: unknown = desk.lineage.handedWork.took) => ({ ...desk, lineage: { handedWork: { gave: [gave], took } } });
const problems = (file: unknown, text = JSON.stringify(file)): string[] => {
  const read = readToolFile(text);
  return 'problems' in read ? read.problems : [];
};

describe('a tool’s file', () => {
  it('says what a tool starts a session’s work with, and a machine sends exactly those members', () => {
    const declared = DECLARATIONS.flatMap(({ lineage }) => lineage?.handedWork.took.flatMap((entry) => 'started' in entry ? [entry.started] : []) ?? []);
    expect([...STARTED_MEMBERS].sort()).toEqual(declared.sort());
  });

  it('is read when it is understood in full, and every file that comes with Myco is', () => {
    expect(readToolFile(JSON.stringify(desk))).toEqual({ tool: desk });
    for (const tool of DECLARATIONS) expect(readToolFile(JSON.stringify(tool))).toEqual({ tool });
  });

  // Where the fault is, as its author finds it in the file.
  it.each<[string, unknown, string[]]>([
    ['a field Myco does not know', { ...desk, recognise: { ...desk.recognise, server: 'desk' } }, ['recognise']],
    ['another version', { ...desk, format: 2 }, ['format']],
    ['nothing to know it by', { ...alone, recognise: {} }, ['recognise']],
    ['an id or a name the page can not hold', { ...alone, id: 'failed', name: 'De\nsk' }, ['id', 'name']],
    ['a field that says nothing alone', { ...alone, recognise: { commands: ['desk'], toolPrefix: 'desk_' } }, ['recognise.toolPrefix']],
    ['actions without words or with a wrong name', { ...desk, show: { actions: { open: '', '__proto__x': 'X', 'a:b:c': 'Y', close: 'x'.repeat(61) } } },
      ['show.actions.open', 'show.actions.__proto__x', 'show.actions.a:b:c', 'show.actions.close']],
    ['evidence it can not find, or that is not its own', handing({ action: 'desk_shut', exchange: 'note.key' }, [{ started: 'gen_ai.conversation.id' }, { action: 'desk_open', exchange: 'answer.key', when: 'x' }]),
      ['lineage.handedWork.gave.0.exchange', 'lineage.handedWork.took.1']],
    ['evidence of an action it does not declare, or of another tool’s member', handing({ action: 'desk_shut', exchange: 'answer.key' }, [{ started: 'gen_ai.conversation.id' }]),
      ['lineage.handedWork.gave.0.action', 'lineage.handedWork.took.0.started']],
    ['evidence of a program’s calls', { ...desk, recognise: { commands: ['desk'] } }, ['lineage']],
    ['what another tool has', { ...desk, recognise: { servers: ['hypha'], commands: ['myco'], toolPrefix: 'myco_plans' } }, ['recognise.servers', 'recognise.commands', 'recognise.toolPrefix']],
  ])('is refused for %s, and says where', (_, file, places) => {
    expect(problems(file).map((problem) => problem.split(': ')[0]!).sort()).toEqual([...places].sort());
  });

  it('is refused when it is no JSON, or too large', () => {
    for (const text of ['{', '[]', 'null', JSON.stringify({ ...desk, name: 'x'.repeat(70_000) })]) expect(problems(null, text)).toHaveLength(1);
  });
});
