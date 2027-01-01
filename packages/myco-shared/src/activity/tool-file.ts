/** Reads a tool's file: what it declares, or everything that is wrong with it in words its author can act on. */
import { z } from 'zod';
import type { ToolDeclaration } from './contract.js';
import { DECLARATIONS } from './declarations/index.js';

/** The one version of the format there is. */
const FORMAT = 1;
const FILE_BYTES = 64 * 1024, ACTIONS = 200, WORDS = 60, NAMES = 10;
/** What the session page filters by beside the tools' own ids. */
const RESERVED_IDS = ['key', 'failed'];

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
}).superRefine(({ id, recognise, show, lineage }, context) => {
  const needs = (field: 'toolPrefix' | 'operationField' | 'toolCommand', other: 'servers' | 'commands') => {
    if (recognise[field] !== undefined && recognise[other] === undefined) context.addIssue({ code: 'custom', path: ['recognise', field], message: `needs "${other}" beside it` });
  };
  if (recognise.servers === undefined && recognise.commands === undefined) context.addIssue({ code: 'custom', path: ['recognise'], message: 'must have "servers", "commands" or both' });
  if (recognise.operationField === undefined) for (const key of Object.keys(show?.actions ?? {}).filter((key) => key.includes(':'))) {
    context.addIssue({ code: 'custom', path: ['show', 'actions', key], message: 'names an operation, which needs "recognise.operationField"' });
  }
  if (lineage !== undefined && recognise.servers === undefined) context.addIssue({ code: 'custom', path: ['lineage'], message: 'needs "recognise.servers": only calls of a server\'s tools are evidence' });
  for (const side of ['gave', 'took'] as const) lineage?.handedWork[side].forEach((entry, index) => {
    if ('action' in entry && !Object.hasOwn(show?.actions ?? {}, entry.action)) context.addIssue({ code: 'custom', path: ['lineage', 'handedWork', side, index, 'action'], message: 'must be one of "show.actions"' });
    if ('started' in entry && !entry.started.startsWith(`${id}.`)) context.addIssue({ code: 'custom', path: ['lineage', 'handedWork', side, index, 'started'], message: `must begin with the tool's id, such as "${id}.task"` });
  });
  needs('toolPrefix', 'servers');
  needs('operationField', 'servers');
  needs('toolCommand', 'commands');
}) satisfies z.ZodType<ToolDeclaration>;

/** What of `tool` another tool has already, each as a problem. */
function taken({ id, recognise }: ToolDeclaration, others: readonly ToolDeclaration[]): string[] {
  return others.filter((other) => other.id !== id).flatMap(({ name: owner, recognise: theirs }) => [
    ...(recognise.servers ?? []).filter((server) => theirs.servers?.includes(server)).map((server) => `recognise.servers: "${server}" is ${owner}'s`),
    ...(recognise.commands ?? []).filter((command) => theirs.commands?.includes(command)).map((command) => `recognise.commands: "${command}" is ${owner}'s`),
    ...[recognise.toolPrefix].filter((mine) => mine !== undefined && theirs.toolPrefix !== undefined && (mine.startsWith(theirs.toolPrefix) || theirs.toolPrefix.startsWith(mine)))
      .map((mine) => `recognise.toolPrefix: names that begin with "${mine}" are ${owner}'s`),
  ]);
}

export type ToolFile = { tool: ToolDeclaration } | { problems: string[] };

/** The tool a file's text declares beside `others`. A file that is not understood in full declares none. */
export function readToolFile(text: string, others: readonly ToolDeclaration[] = DECLARATIONS): ToolFile {
  if (new TextEncoder().encode(text).length > FILE_BYTES) return { problems: [`the file may have at most ${FILE_BYTES / 1024} KB`] };
  let value: unknown;
  try { value = JSON.parse(text); } catch (error) { return { problems: [`the file is not JSON: ${(error as Error).message}`] }; }
  const read = SCHEMA.safeParse(value, { error: inWords });
  if (!read.success) {
    return { problems: read.error.issues.map((issue) => {
      const said = issue.code === 'invalid_key' ? issue.issues.map(({ message }) => message).join('; ') : issue.message;
      return issue.path.length === 0 ? said : `${issue.path.join('.')}: ${said}`;
    }) };
  }
  const problems = taken(read.data, others);
  return problems.length === 0 ? { tool: read.data } : { problems };
}
