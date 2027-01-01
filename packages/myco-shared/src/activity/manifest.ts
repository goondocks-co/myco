/** Reads a plugin's manifest: what it declares, or everything that is wrong with it in words its author can act on. */
import { z } from 'zod';
import type { PluginManifest } from './contract.js';
import { MYCO } from './plugins.js';

/** The one version of the format there is. */
const FORMAT = 1;
const FILE_BYTES = 32 * 1024, ACTIONS = 200, WORDS = 60, NAMES = 10;
/** What the session page filters by beside the tools' own ids. */
const RESERVED_IDS = ['key', 'failed', MYCO.id];

const name = (what: string) => z.string().regex(/^[A-Za-z0-9_][\w.-]{0,63}$/, `must be ${what}: letters, digits, ".", "_" and "-", at most 64`);
/** Between a server and its tool, harnesses write `__`, so neither name can hold it. */
const TOOL = '(?!\\S*__)[A-Za-z][\\w.-]{0,63}';
const server = name('the name of an MCP server').refine((value) => !value.includes('__'), 'may not have "__" in it');
const names = (each: z.ZodType<string>) => z.array(each).min(1, 'must name at least one').max(NAMES, `may name at most ${NAMES}`);
const words = (limit: number) => z.string().regex(/^[^\p{C}]*\S[^\p{C}]*$/u, 'must be words on one line').max(limit, `may have at most ${limit} characters`);
const option = z.string().regex(/^-{1,2}[\w-]{1,40}$/, 'must be an option as it is typed, such as "--input"');
/** A server's tool, with the operation behind it, or the first words of a command. */
const action = z.string().max(100, 'may have at most 100 characters')
  .regex(new RegExp(`^${TOOL}(?::[\\w.-]{1,64}|(?: [\\w.-]+)+)?$`), 'must be a tool ("create_task"), a tool and its operation ("tasks:create") or the first words of a command ("server update")');

const path = z.string().max(200, 'may have at most 200 characters')
  .regex(/^(?:asked|answer)(?:\.[A-Za-z_][\w-]*){1,8}$/, 'must say where the value is: "asked" or "answer", then field names, such as "answer.task.uid"');
const ofCall = z.strictObject({ action, exchange: path, title: path.optional() });
const ofStart = z.strictObject({ started: z.string().regex(/^[a-z0-9_.-]+$/, 'must be lower-case letters, digits, ".", "_" and "-"').max(64, 'may have at most 64 characters') });
const ofServer = ofCall.extend({ action: z.string().regex(new RegExp(`^${TOOL}(?::[\\w.-]{1,64})?$`), 'must be a tool of the server, or a tool and its operation') });
const sides = <Side extends z.ZodType>(side: Side) => z.array(side).min(1, 'must name at least one').max(NAMES, `may name at most ${NAMES}`);

/** A fault the schema has no words of its own for. */
const inWords: z.core.$ZodErrorMap = (issue) => issue.code === 'unrecognized_keys' ? `has ${issue.keys.map((key) => `"${key}"`).join(', ')}, which Myco does not know`
  : issue.code !== 'invalid_type' ? undefined
  : issue.input === undefined ? 'is missing' : `must be ${{ array: 'a list', object: 'an object', record: 'an object', string: 'a text' }[String(issue.expected)] ?? issue.expected}`;

const SCHEMA = z.strictObject({
  format: z.literal(FORMAT, `must be ${FORMAT}`),
  id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'must be lower-case letters, digits and "-", and begin with a letter').refine((id) => !RESERVED_IDS.includes(id), 'is a word Myco uses itself'),
  name: words(40),
  recognise: z.strictObject({
    servers: names(server).optional(),
    toolPrefix: z.string().regex(new RegExp(`^${TOOL}$`), 'must be how the names of its tools begin: a letter, then letters, digits, ".", "_" and "-"').optional(),
    operationField: name('the name of an argument').optional(),
    commands: names(name('the name of a program')).optional(),
    toolCommand: z.strictObject({ words: words(100), input: option, valued: z.array(option).max(20, 'may name at most 20') }).optional(),
  }),
  show: z.strictObject({
    actions: z.record(action, words(WORDS)).refine((actions) => Object.keys(actions).length <= ACTIONS, `may have at most ${ACTIONS}`).optional(),
  }).optional(),
  lineage: z.strictObject({
    handedWork: z.strictObject({
      gave: sides(ofServer),
      took: sides(z.unknown().transform((side, context) => {
        if (typeof side === 'object' && side !== null && !('started' in side) && !('action' in side)) {
          context.addIssue({ code: 'custom', message: 'must have "action" and "exchange", or "started"' });
          return z.NEVER;
        }
        const read = (typeof side === 'object' && side !== null && 'started' in side ? ofStart : ofServer).safeParse(side, { error: inWords });
        if (read.success) return read.data;
        for (const { message, path: at } of read.error.issues) context.addIssue({ code: 'custom', message, path: at });
        return z.NEVER;
      })),
    }),
  }).optional(),
}) satisfies z.ZodType<PluginManifest>;

/** Whether a text can be a plugin's id. */
export const isPluginId = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(value);

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : {};
/** The texts of a list; undefined where there is no list at all. */
const texts = (value: unknown): string[] | undefined => value === undefined ? undefined : Array.isArray(value) ? value.filter((one) => typeof one === 'string') : [];

interface Fault { at: string; message: string }

/** What does not fit together in a manifest, or is another plugin's, as far as it can be read: what is there but wrong is another's to tell. */
function misfits(file: Fields, others: readonly PluginManifest[]): Fault[] {
  const { id, lineage } = file, recognise = fields(file.recognise), handedWork = fields(fields(lineage).handedWork);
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
    ...others.filter((other) => other.id !== id).flatMap(({ name: owner, recognise: theirs }) => [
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
  const read = SCHEMA.safeParse(value, { error: inWords });
  const faults: Fault[] = read.success ? [] : read.error.issues.map((issue) => ({ at: issue.path.join('.'),
    message: issue.code === 'invalid_key' ? issue.issues.map(({ message }) => message).join('; ') : issue.message }));
  if (fields(value) === value) faults.push(...misfits(fields(value), others).filter(({ at }) => !faults.some((fault) => fault.at === at)));
  return read.success && faults.length === 0 ? { plugin: read.data } : { problems: faults.map(({ at, message }) => at === '' ? `the manifest ${message}` : `${at}: ${message}`) };
}
