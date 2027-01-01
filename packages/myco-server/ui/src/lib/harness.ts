/** The agents Myco captures from, by id, each with the name a person reads, in the order a filter offers them. */
const AGENTS = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  'grok-build': 'Grok Build',
  opencode: 'OpenCode',
  pi: 'Pi',
  antigravity: 'Antigravity',
  copilot: 'Copilot',
  windsurf: 'Windsurf',
  cline: 'Cline',
} as const;
export const CAPTURED_AGENTS: readonly string[] = Object.keys(AGENTS);

/** The harness name a person reads, from the id a worker, a run or a transcript carries. */
const HARNESS_LABEL: Record<string, string> = { ...AGENTS, unrecorded: 'Agent not recorded' };

export function harnessLabel(id: string): string {
  return HARNESS_LABEL[id] ?? id;
}
