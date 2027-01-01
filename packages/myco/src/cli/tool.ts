import fs from 'node:fs';
import { StreamableHTTPClientTransport, type Client } from '@modelcontextprotocol/client';
import { DECLARATIONS } from '@goondocks/myco-shared/activity/declarations';
import { readToolFile } from '@goondocks/myco-shared/activity/tool-file';
import { terminalSafe } from '@goondocks/myco-shared/terminal-safe';
import { credentialRequiredError } from '@myco/mcp/credential-refusal.js';
import { declaredCredentialSource, deploymentTransport, resolveDeploymentUpstream, withoutCredentialFlag } from '@myco/mcp/deployment-upstream.js';
import { requireToolResult, withMcpClient as withTransportClient, type ToolCallError, type ToolCallOutcome } from '@myco/mcp/client-call.js';
import type { CredentialSource } from '@myco/member/constants.js';
import { ENV_MEMBER_TOKEN, ENV_PROJECT, ENV_SERVER_URL } from '@myco/member/credential.js';

/** CLI client of the member's Deployment MCP surface. */

type ToolCliError = ToolCallError;

interface ToolCliEnvelope {
  ok: boolean;
  tool?: string;
  result?: unknown;
  error?: ToolCliError;
}

interface ParsedCallArgs {
  tool?: string;
  input?: string;
}

/** Says whether Myco can read a tool's file, and what is wrong with it. It asks no Deployment. */
async function checkFile(file: string | undefined): Promise<void> {
  const fail = (said: string) => { process.exitCode = 1; return writeStdout(`${said}\n`); };
  if (file === undefined) return fail('Usage: myco tool check <file>');
  let text: string;
  try { text = fs.readFileSync(file, 'utf-8'); } catch (error) { return fail(`Could not read the file: ${(error as Error).message}`); }
  const read = readToolFile(text);
  if ('problems' in read) return fail(['Myco can not use this file:', ...read.problems.map((problem) => `  ${terminalSafe(problem)}`)].join('\n'));
  const { name, recognise: { servers = [], commands = [] }, show } = read.tool;
  const known = [...servers.map((server) => `the MCP server ${server}`), ...commands.map((command) => `the command ${command}`)].join(', ');
  const replaced = DECLARATIONS.some(({ id }) => id === read.tool.id) ? ` Myco comes with a file for "${read.tool.id}", which this one would replace.` : '';
  return writeStdout(`Myco can use this file. It knows ${name} by ${known}, and has words for ${Object.keys(show?.actions ?? {}).length} actions.${replaced}\n`);
}

export async function run(args: string[], _vaultDir: string): Promise<void> {
  if (args[0] === 'check') return checkFile(args[1]);
  let source: CredentialSource | null;
  try {
    source = declaredCredentialSource(args);
  } catch (error) {
    await writeEnvelope({ ok: false, error: { code: 'invalid_arguments', message: (error as Error).message } });
    process.exitCode = 1;
    return;
  }
  if (source === null) {
    await writeEnvelope({ ok: false, error: credentialRequiredError('tool') });
    process.exitCode = 1;
    return;
  }
  const [subcommand, ...rest] = withoutCredentialFlag(args);
  const json = rest.includes('--json');

  if (subcommand === 'list') {
    const listed = await withMcpClient(source, (client) => client.listTools());
    if (!listed.ok) {
      await writeEnvelope({ ok: false, error: listed.error });
      process.exitCode = 1;
      return;
    }
    const definitions = listed.value.tools;
    if (json) {
      await writeEnvelope({ ok: true, result: definitions });
      return;
    }
    for (const definition of definitions) console.log(definition.name);
    return;
  }

  if (subcommand === 'call') {
    let parsed: ParsedCallArgs;
    try {
      parsed = parseCallArgs(rest);
    } catch (error) {
      await writeEnvelope({ ok: false, error: { code: 'invalid_arguments', message: (error as Error).message } });
      process.exitCode = 1;
      return;
    }
    const tool = parsed.tool;
    if (!tool) {
      await writeEnvelope({ ok: false, error: { code: 'missing_tool', message: 'Usage: tool call <tool-name> --json --input <json|@file>' } });
      process.exitCode = 1;
      return;
    }

    let input: unknown;
    try {
      input = parseInput(parsed.input ?? '{}');
    } catch (error) {
      await writeEnvelope({ ok: false, tool, error: { code: 'invalid_json', message: (error as Error).message } });
      process.exitCode = 1;
      return;
    }
    // Null input is an empty argument object.
    if (input === null) input = {};
    // MCP arguments must be an object.
    if (typeof input !== 'object' || Array.isArray(input)) {
      await writeEnvelope({
        ok: false,
        tool,
        error: { code: 'invalid_input', message: 'Tool arguments must be a JSON object' },
      });
      process.exitCode = 1;
      return;
    }

    const called = await withMcpClient(source, (client) =>
      client.callTool({ name: tool, arguments: input as Record<string, unknown> }).then(requireToolResult));
    if (!called.ok) {
      await writeEnvelope({ ok: false, tool, error: called.error });
      process.exitCode = 1;
      return;
    }
    // A tool that answered nothing is an explicit null, so every success carries a result.
    await writeEnvelope({ ok: true, tool, result: called.value ?? null });
    return;
  }

  await writeEnvelope({ ok: false, error: { code: 'unknown_command', message: 'Usage: tool <list|call|check> [args]' } });
  process.exitCode = 1;
}

/** What to do when no credential resolves, naming no path, server or value: this envelope is shown inside an agent. */
const NO_CREDENTIAL: Readonly<Record<CredentialSource, string>> = {
  registry: 'This project has no usable Myco connection on this machine. Run `myco member status` in the project to see why; `myco member join` connects it.',
  env: `The Myco connection this environment supplies is missing or not usable. Check ${ENV_SERVER_URL}, ${ENV_MEMBER_TOKEN} and ${ENV_PROJECT}.`,
};

async function transportFor(source: CredentialSource): Promise<{ ok: true; transport: StreamableHTTPClientTransport } | { ok: false; error: ToolCliError }> {
  const upstream = resolveDeploymentUpstream(source, { cwd: process.cwd(), env: process.env, invokedBy: 'tool' });
  if (!upstream) return { ok: false, error: { code: 'credential_unavailable', message: NO_CREDENTIAL[source] } };
  return { ok: true, transport: deploymentTransport(upstream) };
}

/** Run `fn` against a fresh client over this invocation's transport, and close. */
async function withMcpClient<T>(
  source: CredentialSource,
  fn: (client: Client) => Promise<T>,
): Promise<ToolCallOutcome<T>> {
  const resolved = await transportFor(source);
  if (!resolved.ok) return resolved;
  return withTransportClient(resolved.transport, fn);
}

function parseCallArgs(args: string[]): ParsedCallArgs {
  const parsed: ParsedCallArgs = {};
  for (let idx = 0; idx < args.length; idx++) {
    const arg = args[idx];
    if (arg === '--json') continue;
    if (arg === '--input') {
      const value = args[idx + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --input');
      }
      parsed.input = value;
      idx++;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (parsed.tool) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    parsed.tool = arg;
  }
  return parsed;
}

function parseInput(value: string): unknown {
  const raw = value.startsWith('@')
    ? fs.readFileSync(value.slice(1), 'utf-8')
    : value;
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON input: ${(error as Error).message}`);
  }
}

function writeEnvelope(envelope: ToolCliEnvelope): Promise<void> {
  return writeStdout(`${JSON.stringify(envelope, null, 2)}\n`);
}

function writeStdout(output: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(output, (error?: Error | null) => {
      if (error) reject(error);
      else resolve();
    });
  });
}
