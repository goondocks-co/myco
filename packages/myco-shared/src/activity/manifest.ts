/** Reads a plugin's manifest: what it declares, or everything that is wrong with it in words its author can act on. The dashboard checks with it too, so it needs no library. */
import type { PluginManifest } from './contract.js';
import { REPORT_TAGS, tagsOf } from './messages.js';
import { MYCO } from './plugins.js';

/** The one version of the format there is. */
const FORMAT = 1;
const FILE_BYTES = 32 * 1024, ACTIONS = 200, WORDS = 60, NAMES = 10;
/** What the session page filters turns by beside the tools' own ids, and Myco's own. */
const RESERVED_IDS = ['all', 'failed', 'key', 'you', MYCO.id];

interface Fault { at: string; message: string }
/** What is wrong with the value that stands at a place in the file. */
type Check = (value: unknown, at: string) => Fault[];
type Rule = [holds: (value: string) => boolean, message: string];

const isFields = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const wrong = (value: unknown, at: string, what: string): Fault[] => [{ at, message: value === undefined ? 'is missing' : `must be ${what}` }];
const under = (at: string, field: string | number): string => at === '' ? String(field) : `${at}.${field}`;
const shape = (pattern: RegExp, message: string): Rule => [(value) => pattern.test(value), message];
const atMost = (limit: number): Rule => [(value) => value.length <= limit, `may have at most ${limit} characters`];

const text = (...rules: Rule[]): Check => (value, at) => typeof value !== 'string' ? wrong(value, at, 'a text') : rules.flatMap(([holds, message]) => holds(value) ? [] : [{ at, message }]);
const list = (each: Check, { least, most }: { least: number; most: number }): Check => (value, at) => !Array.isArray(value) ? wrong(value, at, 'a list') : [
  ...(value.length < least ? [{ at, message: 'must name at least one' }] : value.length > most ? [{ at, message: `may name at most ${most}` }] : []),
  ...value.flatMap((one, index) => each(one, under(at, index))),
];
/** An object with these fields and no other. A field named in `optional` may be left out. */
const object = (needed: Record<string, Check>, optional: Record<string, Check> = {}): Check => (value, at) => {
  if (!isFields(value)) return wrong(value, at, 'an object');
  const unknown = Object.keys(value).filter((field) => !Object.hasOwn(needed, field) && !Object.hasOwn(optional, field));
  return [
    ...(unknown.length === 0 ? [] : [{ at, message: `has ${unknown.map((field) => `"${field}"`).join(', ')}, which Myco does not know` }]),
    ...Object.entries(needed).flatMap(([field, check]) => check(value[field], under(at, field))),
    ...Object.entries(optional).flatMap(([field, check]) => value[field] === undefined ? [] : check(value[field], under(at, field))),
  ];
};

const name = (what: string, ...more: Rule[]) => text(shape(/^[A-Za-z0-9_][\w.-]{0,63}$/, `must be ${what}: letters, digits, ".", "_" and "-", at most 64`), ...more);
const names = (each: Check) => list(each, { least: 1, most: NAMES });
const words = (limit: number) => text(shape(/^[^\p{C}]*\S[^\p{C}]*$/u, 'must be words on one line'), atMost(limit));
/** Between a server and its tool, harnesses write `__`, so neither name can hold it. */
const TOOL = '(?!\\S*__)[A-Za-z][\\w.-]{0,63}';
/** A server's tool, with the operation behind it, or the first words of a command. */
const action = text(atMost(100), shape(new RegExp(`^${TOOL}(?::[\\w.-]{1,64}|(?: [\\w.-]+)+)?$`), 'must be a tool ("create_task"), a tool and its operation ("tasks:create") or the first words of a command ("server update")'));
const option = text(shape(/^-{1,2}[\w-]{1,40}$/, 'must be an option as it is typed, such as "--input"'));
const path = text(atMost(200), shape(/^(?:asked|answer)(?:\.[A-Za-z_][\w-]*){1,8}$/, 'must say where the value is: "asked" or "answer", then field names, such as "answer.task.uid"'));

const actions: Check = (value, at) => !isFields(value) ? wrong(value, at, 'an object') : [
  ...(Object.keys(value).length > ACTIONS ? [{ at, message: `may have at most ${ACTIONS}` }] : []),
  ...Object.entries(value).flatMap(([key, said]) => [...action(key, under(at, key)), ...words(WORDS)(said, under(at, key))]),
];
const ofCall = object({ action: text(shape(new RegExp(`^${TOOL}(?::[\\w.-]{1,64})?$`), 'must be a tool of the server, or a tool and its operation')), exchange: path }, { title: path });
const ofStart = object({ started: text(shape(/^[a-z0-9_.-]+$/, 'must be lower-case letters, digits, ".", "_" and "-"'), atMost(64)) });
const took: Check = (value, at) => !isFields(value) ? wrong(value, at, 'an object')
  : 'started' in value ? ofStart(value, at) : 'action' in value ? ofCall(value, at) : [{ at, message: 'must have "action" and "exchange", or "started"' }];

const tag = text(shape(/^[a-z][a-z0-9]*(?:[-_:][a-z0-9]+)*$/, 'must be the name of a tag: lower-case letters, digits, "-", "_" and ":"'), atMost(64), [(value) => !REPORT_TAGS.includes(value), 'is a tag that agents use for reports']);
const attribute = text(shape(/^[a-z][a-z0-9_-]*$/, 'must be the name of an attribute: lower-case letters, digits, "-" and "_"'), atMost(40));

const PLUGIN_ID = /^[a-z][a-z0-9-]{0,39}$/;
const manifest = object({
  format: (value, at) => value === FORMAT ? [] : wrong(value, at, String(FORMAT)),
  id: text(shape(PLUGIN_ID, 'must be lower-case letters, digits and "-", and begin with a letter'), [(id) => !RESERVED_IDS.includes(id), 'is a word Myco uses itself']),
  name: words(40),
  recognise: object({}, {
    servers: names(name('the name of an MCP server', [(value) => !value.includes('__'), 'may not have "__" in it'])),
    toolPrefix: text(shape(new RegExp(`^${TOOL}$`), 'must be how the names of its tools begin: a letter, then letters, digits, ".", "_" and "-"')),
    operationField: name('the name of an argument'),
    commands: names(name('the name of a program')),
    toolCommand: object({ words: words(100), input: option, valued: list(option, { least: 0, most: 20 }) }),
  }),
}, {
  show: object({}, { actions }),
  messages: object({ tag, person: object({ attribute, is: text(shape(/^[^\p{C}]+$/u, 'must be a value on one line'), atMost(64)) }), sender: attribute }, { question: object({ tag, key: attribute }) }),
  lineage: object({ handedWork: object({ gave: names(ofCall), took: names(took) }) }),
});

/** Whether a text can be a plugin's id. */
export const isPluginId = (value: unknown): value is string => typeof value === 'string' && PLUGIN_ID.test(value);

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => isFields(value) ? value : {};
/** The texts of a list; undefined where there is no list at all. */
const texts = (value: unknown): string[] | undefined => value === undefined ? undefined : Array.isArray(value) ? value.filter((one) => typeof one === 'string') : [];

/** What does not fit together in a manifest, or is another plugin's, as far as it can be read: what is there but wrong is another's to tell. */
function misfits(file: Fields, others: readonly PluginManifest[]): Fault[] {
  const { id, lineage } = file, recognise = fields(file.recognise), messages = fields(file.messages), handedWork = fields(fields(lineage).handedWork);
  const servers = texts(recognise.servers), commands = texts(recognise.commands), actions = Object.keys(fields(fields(file.show).actions));
  const toolPrefix = typeof recognise.toolPrefix === 'string' ? recognise.toolPrefix : '';
  const needs = (field: 'toolPrefix' | 'operationField' | 'toolCommand', other: 'servers' | 'commands'): Fault[] =>
    recognise[field] !== undefined && recognise[other] === undefined ? [{ at: `recognise.${field}`, message: `needs "${other}" beside it` }] : [];
  return [
    ...(servers === undefined && commands === undefined ? [{ at: 'recognise', message: 'must have "servers", "commands" or both' }] : []),
    ...needs('toolPrefix', 'servers'), ...needs('operationField', 'servers'), ...needs('toolCommand', 'commands'),
    ...actions.flatMap((key) => key.includes(':') && recognise.operationField === undefined ? [{ at: `show.actions.${key}`, message: 'names an operation, which needs "recognise.operationField"' }]
      : key.includes(' ') && commands === undefined ? [{ at: `show.actions.${key}`, message: 'names a command, which needs "recognise.commands"' }]
      : commands === undefined && !key.startsWith(toolPrefix) ? [{ at: `show.actions.${key}`, message: `must begin with "${toolPrefix}", or no call is ever it` }] : []),
    ...(lineage !== undefined && servers === undefined ? [{ at: 'lineage', message: 'needs "recognise.servers": only calls of a server\'s tools are evidence' }] : []),
    ...(['gave', 'took'] as const).flatMap((side) => (Array.isArray(handedWork[side]) ? handedWork[side] : []).flatMap((entry: unknown, index) => {
      const { action, started } = fields(entry);
      const at = `lineage.handedWork.${side}.${index}`;
      if (typeof started === 'string') return started.startsWith(`${id}.`) ? [] : [{ at: `${at}.started`, message: `must begin with the plugin's id, such as "${id}.task"` }];
      if (typeof action !== 'string') return [];
      if (!actions.includes(action)) return [{ at: `${at}.action`, message: 'must be one of "show.actions"' }];
      return action.startsWith(toolPrefix) ? [] : [{ at: `${at}.action`, message: `must begin with "${toolPrefix}", or no call is ever it` }];
    })),
    ...(typeof messages.tag === 'string' && messages.tag === fields(messages.question).tag ? [{ at: 'messages.question.tag', message: 'must be another tag than the message has' }] : []),
    ...others.filter((other) => other.id !== id).flatMap(({ name: owner, recognise: theirs, messages: marks }) => [
      ...([['messages.tag', messages.tag], ['messages.question.tag', fields(messages.question).tag]] as const).flatMap(([at, one]) => tagsOf(marks).some((theirTag) => theirTag === one) ? [{ at, message: `"${String(one)}" is ${owner}'s` }] : []),
      ...(servers ?? []).filter((one) => theirs.servers?.includes(one)).map((one) => ({ at: 'recognise.servers', message: `"${one}" is ${owner}'s` })),
      ...(commands ?? []).filter((one) => theirs.commands?.includes(one)).map((one) => ({ at: 'recognise.commands', message: `"${one}" is ${owner}'s` })),
      ...(toolPrefix !== '' && theirs.toolPrefix !== undefined && (toolPrefix.startsWith(theirs.toolPrefix) || theirs.toolPrefix.startsWith(toolPrefix))
        ? [{ at: 'recognise.toolPrefix', message: `names that begin with "${toolPrefix}" are ${owner}'s` }] : []),
    ]),
  ];
}

/** What `id` is told where the plugin it names is there already, and where an edit would change it. */
export const idTaken = (id: string): string => `id: is "${id}", which is there already. Edit that one`;
export const idStays = (id: string): string => `id: was "${id}". Myco finds what it stored by it, so it can't change`;

export type ManifestRead = { plugin: PluginManifest } | { problems: string[] };

/** The plugin a manifest's text declares beside `others`. One that is not understood in full declares none. */
export function readManifest(text: string, others: readonly PluginManifest[] = [MYCO]): ManifestRead {
  if (new TextEncoder().encode(text).length > FILE_BYTES) return { problems: [`the manifest may have at most ${FILE_BYTES / 1024} KB`] };
  let value: unknown;
  try { value = JSON.parse(text); } catch (error) { return { problems: [`the manifest is not JSON: ${(error as Error).message}`] }; }
  const faults = manifest(value, '');
  if (isFields(value)) faults.push(...misfits(value, others).filter(({ at }) => !faults.some((fault) => fault.at === at)));
  return faults.length === 0 ? { plugin: value as PluginManifest } : { problems: faults.map(({ at, message }) => at === '' ? `the manifest ${message}` : `${at}: ${message}`) };
}
