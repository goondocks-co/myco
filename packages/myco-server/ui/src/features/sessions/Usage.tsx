import type { ToolUsage } from './wire';

export function ToolUsageLine({ tools }: { tools: ToolUsage[] }) {
  return <span className="break-words">{tools.length === 0 ? 'No tool calls recorded' : tools.map((tool) => tool.toolName + ' × ' + tool.count).join(' · ')}</span>;
}
