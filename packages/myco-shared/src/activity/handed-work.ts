/** What a call, or a session's start, says of work that passes between two sessions, by what each plugin's manifest counts as evidence. */
import { callAnswer } from '../myco-activity.js';
import { callArguments, namedCall } from './calls.js';
import type { PluginManifest } from './contract.js';
import { isExchange } from './exchange.js';
import { recognise } from './recognise.js';

/** One side of an exchange. The other side is whoever names the same value through the same tool. */
export interface HandedWorkEvidence { kind: 'gave_work' | 'took_work'; source: string; exchange: string; title: string | null }

const TITLE_CHARS = 120;
/** How far into a text its first line is looked for. */
const TITLE_WITHIN = 2_000;

/** What stands at a path such as `answer.task.uid`. */
function at(path: string, roots: { asked: unknown; answer: unknown }): unknown {
  return path.split('.').reduce<unknown>((held, field) => typeof held === 'object' && held !== null && Object.hasOwn(held, field) ? (held as Record<string, unknown>)[field] : undefined, roots);
}

function firstLine(value: unknown): string | null {
  const line = typeof value === 'string' ? value.slice(0, TITLE_WITHIN).trimStart().split(/[\r\n]/, 1)[0]!.replace(/\p{C}/gu, '').trim() : '';
  if (line === '') return null;
  const characters = [...line];
  return characters.length <= TITLE_CHARS ? line : `${characters.slice(0, TITLE_CHARS - 1).join('').trimEnd()}…`;
}

/** What a successful call of a server's tool proves. Nothing is read from an answer that was cut. */
export function handedWorkOfCall(toolName: string, input: unknown, output: unknown, plugins: readonly PluginManifest[]): HandedWorkEvidence[] {
  const called = recognise(toolName, input, plugins);
  const handedWork = plugins.find(({ id }) => id === called?.tool)?.lineage?.handedWork;
  if (called === null || handedWork === undefined) return [];
  const names = called.operation === null ? [called.action] : [called.action, `${called.action}:${called.operation}`];
  const sides = [...handedWork.gave.map((entry) => ({ kind: 'gave_work' as const, entry })), ...handedWork.took.flatMap((entry) => 'started' in entry ? [] : [{ kind: 'took_work' as const, entry }])]
    .filter(({ entry }) => names.includes(entry.action));
  if (sides.length === 0) return [];
  const answer = callAnswer(output);
  if (answer === undefined) return [];
  const roots = { asked: callArguments(namedCall(toolName, input)?.input), answer };
  return sides.flatMap(({ kind, entry }) => {
    const exchange = at(entry.exchange, roots);
    return isExchange(exchange) ? [{ kind, source: called.tool, exchange, title: entry.title === undefined ? null : firstLine(at(entry.title, roots)) }] : [];
  });
}

/** One member a session was started with: the plugin whose member it is, by the id its name begins with, and the work it names. */
export interface StartedWork { plugin: string; member: string; exchange: string }

/** What a session's start says it was started with, each as `<member>=<value>`. */
export const startedWork = (startedWith: readonly string[]): StartedWork[] => startedWith.flatMap((item) => {
  const split = item.indexOf('='), member = item.slice(0, split), exchange = item.slice(split + 1);
  return split > 0 && isExchange(exchange) ? [{ plugin: member.split('.')[0]!, member, exchange }] : [];
});

/** The members of `BAGGAGE` these plugins' tools start a session's work with. A machine sends no other member. */
export const startedMembers = (plugins: readonly PluginManifest[]): string[] =>
  plugins.flatMap(({ lineage }) => (lineage?.handedWork.took ?? []).flatMap((entry) => 'started' in entry ? [entry.started] : []));
