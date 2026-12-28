import { cleanAntigravityUserPrompt } from '@goondocks/myco-shared/antigravity-parser';
import { describe, it, expect } from 'bun:test';
import { AntigravityJsonlParser } from '@myco/symbionts/parsers/antigravity-jsonl.js';

// Retained USER_INPUT / PLANNER_RESPONSE transcript steps; hook transcript contract: https://antigravity.google/docs/hooks#common-input-fields
/** Build a JSONL string from an array of step objects. */
function toJsonl(rows: Record<string, unknown>[]): string {
  return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

function userInput(stepIndex: number, prompt: string, ts = '2026-05-23T20:20:53Z'): Record<string, unknown> {
  return {
    step_index: stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: ts,
    content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nLocal time noise\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nModel toggle noise\n</USER_SETTINGS_CHANGE>`,
  };
}

function plannerWithTool(stepIndex: number, name: string, args: Record<string, unknown>): Record<string, unknown> {
  return {
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-05-23T20:20:54Z',
    tool_calls: [{ name, args }],
  };
}

function plannerWithReply(stepIndex: number, content: string): Record<string, unknown> {
  return {
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-05-23T20:20:55Z',
    content,
  };
}

function toolResult(stepIndex: number, type: string, content: string): Record<string, unknown> {
  return {
    step_index: stepIndex,
    source: 'MODEL',
    type,
    status: 'DONE',
    created_at: '2026-05-23T20:20:55Z',
    content,
  };
}

describe('AntigravityJsonlParser', () => {
  const parser = new AntigravityJsonlParser();

  it('parses a single-turn session with a user prompt, two tool calls, and a final reply', () => {
    const content = toJsonl([
      userInput(0, 'hello'),
      plannerWithTool(3, 'call_mcp_tool', { Arguments: { op: 'list' }, ServerName: 'myco', ToolName: 'myco_plans' }),
      toolResult(4, 'MCP_TOOL', 'plan list output'),
      plannerWithTool(7, 'run_command', { CommandLine: 'git status', Cwd: '/Users/chris/repos/myco' }),
      toolResult(8, 'RUN_COMMAND', 'On branch main'),
      plannerWithReply(10, 'Hello! Here is the status.'),
    ]);

    const turns = parser.parseTurns(content);
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(turn.prompt).toBe('hello');
    expect(turn.toolCount).toBe(2);
    expect(turn.toolBreakdown).toEqual({ call_mcp_tool: 1, run_command: 1 });
    expect(turn.aiResponse).toBe('Hello! Here is the status.');
    expect(turn.timestamp).toBe('2026-05-23T20:20:53Z');
    // run_command's CommandLine is not a path → no file. The MCP call isn't path-bearing.
    expect(turn.files).toBeUndefined();
  });

  it('deduplicates repeated observations carrying the same submission step', () => {
    const content = toJsonl([
      userInput(0, 'one logical prompt'),
      plannerWithTool(3, 'view_file', { AbsolutePath: '/repo/a.ts' }),
      plannerWithReply(16, 'intermediate'),
      userInput(0, 'one logical prompt'), // restamped at execution 2 start
      plannerWithTool(3, 'view_file', { AbsolutePath: '/repo/b.ts' }),
      plannerWithReply(46, 'final reply'),
    ]);
    const turns = parser.parseTurns(content);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.prompt).toBe('one logical prompt');
    expect(turns[0]!.toolCount).toBe(2);
    expect(turns[0]!.aiResponse).toBe('final reply');
  });
});

describe('cleanAntigravityUserPrompt', () => {
  it('extracts the body of <USER_REQUEST> and strips metadata + settings envelopes', () => {
    const raw =
      '<USER_REQUEST>\nactual prompt\n</USER_REQUEST>\n' +
      '<ADDITIONAL_METADATA>\nLocal time …\n</ADDITIONAL_METADATA>\n' +
      '<USER_SETTINGS_CHANGE>\nmodel switch\n</USER_SETTINGS_CHANGE>';
    expect(cleanAntigravityUserPrompt(raw)).toBe('actual prompt');
  });
});
