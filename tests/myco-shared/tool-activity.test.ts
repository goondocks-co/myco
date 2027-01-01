import { describe, expect, it } from 'bun:test';
import type { PluginManifest } from '@goondocks/myco-shared/activity/contract';
import { MYCO } from '@goondocks/myco-shared/activity/plugins';
import { mycoCallFields, recognise, recogniseCommand } from '@goondocks/myco-shared/activity/recognise';
import { toolUses } from '@goondocks/myco-shared/activity/words';

describe('whose call a tool call is', () => {
  it('knows Myco’s own however a harness spells it, with the operation it names', () => {
    for (const name of ['myco_plans', 'myco-myco_plans', 'myco__myco_plans', 'mcp__myco__myco_plans', 'mcp__plugin_myco_myco__myco_plans']) {
      expect([name, recognise(name, { op: 'list' }, [MYCO])]).toEqual([name, { tool: 'myco', action: 'myco_plans', operation: 'list' }]);
    }
    expect(mycoCallFields('call_mcp_tool', { ServerName: 'myco', ToolName: 'myco_plans', Arguments: { op: 'save' } })).toEqual({ mycoTool: 'myco_plans', mycoOp: 'save' });
    expect(mycoCallFields('mcp__myco__myco_search', '{"query":"x"}')).toEqual({ mycoTool: 'myco_search' });
    expect(mycoCallFields('mcp__myco__myco_plans', '{"op":"get"}')).toEqual({ mycoTool: 'myco_plans', mycoOp: 'get' });
  });

  it('takes no other server’s tool for it, whatever its name', () => {
    for (const name of ['mcp__other__myco_plans', 'mcp__mycology__myco_plans', 'other-myco_plans', 'Bash', 'mcp__myco__other', 'myco_', '']) expect([name, recognise(name, { op: 'list' }, [MYCO])]).toEqual([name, null]);
    expect(recognise('call_mcp_tool', { ServerName: 'other', ToolName: 'myco_plans', Arguments: {} }, [MYCO])).toBeNull();
    expect(recognise('call_mcp_tool', null, [MYCO])).toBeNull();
  });

  it('knows a command by its first words, and keeps nothing of one that is not declared', () => {
    const declared: PluginManifest[] = [{ format: 1, id: 'desk', name: 'Desk',
      recognise: { servers: ['desk'], operationField: 'do', commands: ['desk'], toolCommand: { words: 'call', input: '--with', valued: ['--with', '--as'] } },
      show: { actions: { open: 'Opened', 'open all': 'Opened all', 'desk_note:add': 'Added a note' } } }];
    const of = (command: string) => recogniseCommand(command, declared);
    const action = (name: string, operation: string | null = null) => ({ tool: 'desk', action: name, operation });
    expect(of('desk open a')).toEqual({ actions: [action('open')], shared: false });
    expect(of('cd /a && desk open all --quiet; desk close "private words"')).toEqual({ actions: [action('open all'), action('other')], shared: true });
    for (const order of [`desk_note --with '{"do":"add"}'`, `--plain --as desk_private --with '{"do":"add"}' desk_note`]) expect(of(`desk call ${order}`)).toEqual({ actions: [action('desk_note', 'add')], shared: false });
    // What failed may be the part that could not be read.
    expect(of('desk open; echo "never closed')).toEqual({ actions: [action('open')], shared: true });
    expect(of(`desk call desk_note --with '{"do":"private words"}'; desk call desk_private_words`).actions).toEqual([action('desk_note'), action('other')]);
    expect([of('echo desk open'), of('desk-two open')].map(({ actions }) => actions)).toEqual([[], []]);
    expect(of('desk open;'.repeat(20)).actions).toHaveLength(8);
  });

  it('tells declared tools apart by their server, and a call that names no server is nobody’s', () => {
    const declared: PluginManifest[] = [{ format: 1, id: 'post', name: 'Post', recognise: { servers: ['post'] }, show: { actions: { 'sort-mail': 'Sorted mail' } } },
      { format: 1, id: 'desk', name: 'Desk', recognise: { servers: ['front-desk', 'desk'], operationField: 'do' } }];
    const of = (name: string, input: unknown = {}) => recognise(name, input, declared);
    expect([of('mcp__post__message'), of('mcp__plugin_post_post__message'), of('front-desk-message', { do: 'send' }), of('message'), of('mcp__outpost__message')]).toEqual([
      { tool: 'post', action: 'message', operation: null }, { tool: 'post', action: 'message', operation: null }, { tool: 'desk', action: 'message', operation: 'send' }, null, null]);
    // A name with a hyphen or a capital is a tool's; behind a hyphen it may be a longer server's, unless the tool declares it.
    expect(['mcp__post__sort-mail', 'mcp__post__newMail', 'post-sort-mail', 'post-office-message'].map((name) => of(name)?.action)).toEqual(['sort-mail', 'newMail', 'sort-mail', undefined]);
  });

  it('tells every action in words, whatever a server calls its tool', () => {
    const uses = toolUses([MYCO], ['myco/myco_search', 'myco/constructor', 'gone/toString'].map((name) => ({ name, count: 1, failed: 0 })));
    expect(uses.flatMap(({ actions }) => actions.map(({ words }) => typeof words))).toEqual(['string', 'string', 'string']);
  });
});
