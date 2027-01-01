/** What a tool was used for, in the words of its declaration: the one place that turns what is counted into text. */
import type { PluginManifest } from './contract.js';

/** An action of a tool as it is counted: `<tool>/<action>`, with `:` and the operation where it named one. */
export interface CountedAction { name: string; count: number; failed: number }
export interface ToolUse { tool: string; name: string; actions: { words: string; count: number; failed: number }[] }

/** What people call the tool of this id. */
export const toolName = (plugins: readonly PluginManifest[], tool: string): string => plugins.find(({ id }) => id === tool)?.name ?? tool;

/** The declared tools these counts hold, in the order they are declared; none where a Deployment does not tell them. */
export const usedTools = (plugins: readonly PluginManifest[], counts: Readonly<Record<string, number>> = {}): { tool: string; name: string; count: number }[] =>
  plugins.map(({ id, name }) => ({ tool: id, name, count: counts[id] ?? 0 })).filter(({ count }) => count > 0);

/** An action in words; one its tool does not declare reads "Other". */
export function actionWords(plugins: readonly PluginManifest[], name: string): string {
  const at = name.indexOf('/');
  const { actions = {} } = plugins.find(({ id }) => id === name.slice(0, at))?.show ?? {}, action = name.slice(at + 1);
  return Object.hasOwn(actions, action) ? actions[action]! : 'Other';
}

/** Actions by tool, in the order the tools are declared, each with its words; the most used first and "Other" last. */
export function toolUses(plugins: readonly PluginManifest[], actions: readonly CountedAction[]): ToolUse[] {
  const order = plugins.map(({ id }) => id);
  const uses = new Map<string, Map<string, { count: number; failed: number }>>();
  for (const { name, count, failed } of actions) {
    const tool = name.slice(0, name.indexOf('/')), words = actionWords(plugins, name);
    const held = uses.get(tool) ?? new Map<string, { count: number; failed: number }>();
    const { count: calls, failed: failures } = held.get(words) ?? { count: 0, failed: 0 };
    uses.set(tool, held.set(words, { count: calls + count, failed: failures + failed }));
  }
  const last = (words: string) => Number(words === 'Other');
  return [...uses].sort(([a], [b]) => order.indexOf(a) - order.indexOf(b)).map(([tool, held]) => ({ tool, name: toolName(plugins, tool),
    actions: [...held].map(([words, counts]) => ({ words, ...counts })).sort((a, b) => last(a.words) - last(b.words) || b.count - a.count) }));
}
