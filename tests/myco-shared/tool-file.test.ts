import { describe, expect, it } from 'bun:test';
import { DECLARATIONS } from '@goondocks/myco-shared/activity/declarations';
import { readToolFile } from '@goondocks/myco-shared/activity/tool-file';

const desk = { format: 1, id: 'desk', name: 'Desk', recognise: { servers: ['desk'], commands: ['desk'], operationField: 'do', toolPrefix: 'desk_', toolCommand: { words: 'call', input: '--with', valued: ['--with'] } },
  show: { actions: { desk_open: 'Opened the desk', 'desk_note:add': 'Added a note', 'close all': 'Closed everything' } } };
const problems = (file: unknown, text = JSON.stringify(file)): string[] => {
  const read = readToolFile(text);
  return 'problems' in read ? read.problems : [];
};

describe('a tool’s file', () => {
  it('is read when it is understood in full, and every file that comes with Myco is', () => {
    expect(readToolFile(JSON.stringify(desk))).toEqual({ tool: desk });
    for (const tool of DECLARATIONS) expect(readToolFile(JSON.stringify(tool))).toEqual({ tool });
  });

  // Where the fault is, as its author finds it in the file.
  it.each<[string, unknown, string[]]>([
    ['a field Myco does not know', { ...desk, recognise: { ...desk.recognise, server: 'desk' } }, ['recognise']],
    ['another version', { ...desk, format: 2 }, ['format']],
    ['nothing to know it by', { ...desk, recognise: {} }, ['recognise']],
    ['an id or a name the page can not hold', { ...desk, id: 'failed', name: 'De\nsk' }, ['id', 'name']],
    ['a field that says nothing alone', { ...desk, recognise: { commands: ['desk'], toolPrefix: 'desk_' } }, ['recognise.toolPrefix']],
    ['actions without words or with a wrong name', { ...desk, show: { actions: { open: '', '__proto__x': 'X', 'a:b:c': 'Y', close: 'x'.repeat(61) } } },
      ['show.actions.open', 'show.actions.__proto__x', 'show.actions.a:b:c', 'show.actions.close']],
    ['what another tool has', { ...desk, recognise: { servers: ['hypha'], commands: ['myco'], toolPrefix: 'myco_plans' } }, ['recognise.servers', 'recognise.commands', 'recognise.toolPrefix']],
  ])('is refused for %s, and says where', (_, file, places) => {
    expect(problems(file).map((problem) => problem.split(': ')[0]!).sort()).toEqual([...places].sort());
  });

  it('is refused when it is no JSON, or too large', () => {
    for (const text of ['{', '[]', 'null', JSON.stringify({ ...desk, name: 'x'.repeat(70_000) })]) expect(problems(null, text)).toHaveLength(1);
  });
});
