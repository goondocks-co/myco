/**
 * The Pi member extension against Pi's own callback contract (Pi 0.85:
 * `dist/core/extensions/types.d.ts`). Pi calls every handler as
 * `handler(event, ctx)`: the session's transcript is
 * `ctx.sessionManager.getSessionFile()`, the project is `ctx.cwd`, the prompt
 * is `event.prompt`, and a tool runs as `execute(toolCallId, params, …)` and
 * answers `{ content: [...] }`, throwing to report a failure.
 *
 * The rendered template is imported beside a stub `@sinclair/typebox` (Pi's
 * runtime supplies the real one) and driven with those shapes; a stub binary
 * records every hook and tool call the extension makes.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadManifests, resolvePackageRoot } from '@myco/symbionts/detect.js';
import { SymbiontInstaller } from '@myco/symbionts/installer.js';
import { signInFixture } from '../support/plugin-snippet.js';

const MEMBER_FLAG = Symbol.for('myco.member-extension');
const TOOLS = '{"ok":true,"result":[{"name":"myco_search","description":"search","inputSchema":{"type":"object","properties":{"query":{"description":"q"}}}},{"name":"myco_fail","description":"fails","inputSchema":{"type":"object","properties":{}}}]}';
const ROUTING_KEY = '0123456789abcdef/project';
const SENTINEL = 'sentinel-private-diagnostic';

let dir: string;
let root: string;
let home: string;
let log: string;
let savedHome: string | undefined;
let savedCwd: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-pi-contract-')));
  root = path.join(dir, 'proj');
  home = path.join(dir, 'home');
  log = path.join(dir, 'binary.log');
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  signInFixture(home);
  execFileSync('git', ['init', '-q', root]);
  fs.writeFileSync(path.join(home, 'bin', 'myco'), [
    '#!/bin/sh',
    `if [ "$1 $2" = "member routing-key" ]; then printf '%s\\n' '${ROUTING_KEY}'; exit 0; fi`,
    `printf '%s' "$*" >> '${log}'`,
    `if [ "$1" = hook ]; then printf ' stdin=' >> '${log}'; cat >> '${log}'; if [ \"$2\" = prompt-recall ]; then printf '{\"additionalContext\":\"late Pi memory\"}'; elif [ \"$2\" = user-prompt-submit ]; then printf '{\"recallPending\":true}'; else printf '{}'; fi; fi`,
    // As the CLI does: names alone without --json, a refusal without a credential source, diagnostics on stderr.
    `if [ "$1" = tool ]; then printf '\\n' >> '${log}'; echo "diagnostic $$ ${SENTINEL}" >&2; case " $* " in *" --json "*) ;; *) echo myco_search; exit 0;; esac; case " $* " in *" --credential registry "*) ;; *) printf '{"ok":false,"error":{"code":"credential_required","message":"no credential source"}}'; exit 1;; esac; fi`,
    `if [ "$1 $2" = "tool list" ]; then if [ -f '${dir}/list-answer' ]; then cat '${dir}/list-answer'; grep -q '"ok":true' '${dir}/list-answer'; exit $?; fi; printf '%s' '${TOOLS}'; fi`,
    `if [ "$1 $2 $3" = "tool call myco_search" ]; then printf '{"ok":true,"result":{"hits":1}}'; fi`,
    `if [ "$1 $2 $3" = "tool call myco_fail" ]; then printf '{"ok":false,"error":{"code":"not_found","message":"no spore has that id"}}'; printf '\\n' >> '${log}'; exit 1; fi`,
    `printf '\\n' >> '${log}'`,
  ].join('\n'), { mode: 0o755 });
  savedCwd = process.cwd();
  process.chdir(root);
  savedHome = process.env.MYCO_HOME;
  process.env.MYCO_HOME = home;
});
afterEach(() => {
  process.chdir(savedCwd);
  if (savedHome === undefined) delete process.env.MYCO_HOME; else process.env.MYCO_HOME = savedHome;
  delete (globalThis as Record<symbol, unknown>)[MEMBER_FLAG];
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The member extension as provisioned, importable beside a stub of the one package Pi supplies. */
async function loadExtension(instance = ''): Promise<(pi: unknown) => void> {
  const manifest = loadManifests().find((m) => m.name === 'pi')!;
  const rendered = new SymbiontInstaller(manifest, root, resolvePackageRoot(), false, home).renderMemberPlugin('registry')!;
  const extensionDir = path.join(root, '.pi', 'extensions', 'myco');
  const typebox = path.join(extensionDir, 'node_modules', '@sinclair', 'typebox');
  fs.mkdirSync(typebox, { recursive: true });
  fs.writeFileSync(path.join(typebox, 'package.json'), '{"name":"@sinclair/typebox","type":"module","main":"index.js"}');
  fs.writeFileSync(path.join(typebox, 'index.js'), 'export const Type = { Object: (p) => ({ type: "object", properties: p }), Optional: (s) => s, Any: (o) => ({ ...o }) };\n');
  const file = path.join(extensionDir, 'index.ts');
  fs.writeFileSync(file, rendered);
  return (await import(`${pathToFileURL(file).href}${instance}`)).default;
}

function fakePi() {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
  const tools = new Map<string, { label?: string; execute: (...args: unknown[]) => Promise<{ content: Array<{ type: string; text: string }> }> }>();
  const messages: unknown[] = [];
  return {
    messages,
    handlers, tools,
    pi: {
      on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(name, handler),
      registerTool: (tool: { name: string; label?: string; execute: never }) => tools.set(tool.name, tool),
      sendMessage: (...args: unknown[]) => { messages.push(args); },
    },
  };
}

const calls = (): string[] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);

describe('the Pi member extension under Pi\'s callback contract', () => {
  it('runs every hook verb from (event, ctx), with the transcript from ctx.sessionManager and the prompt from event.prompt', async () => {
    const factory = await loadExtension();
    const { handlers, pi, messages } = fakePi();
    factory(pi);
    const transcript = path.join(dir, 'sessions', '2026-09-19T10-00-00-000Z_0192f1a2-3b4c-7d8e-9f00-112233445566.jsonl');
    const ctx = { cwd: root, sessionManager: { getSessionFile: () => transcript } };

    await handlers.get('session_start')!({ type: 'session_start', reason: 'startup' }, ctx);
    const warm = calls();
    await handlers.get('tool_result')!({ toolName: 'read', toolCallId: 'tool-warm' }, ctx);
    expect(calls()).toEqual(warm);
    await handlers.get('before_agent_start')!({ type: 'before_agent_start', prompt: 'hello pi', systemPrompt: '' }, ctx);
    await handlers.get('tool_result')!({ toolName: 'read', toolCallId: 'tool-one' }, ctx);
    expect(messages).toEqual([[{ customType: 'myco-prompt-context', content: 'late Pi memory', display: false }, { deliverAs: 'steer' }]]);
    await handlers.get('tool_result')!({ toolName: 'read', toolCallId: 'tool-after-context' }, ctx);
    await handlers.get('agent_end')!({ type: 'agent_end', messages: [] }, ctx);
    await handlers.get('session_shutdown')!({ type: 'session_shutdown', reason: 'quit' }, ctx);

    const hooks = calls().filter((line) => line.startsWith('hook '));
    expect(hooks.map((line) => line.split(' stdin=')[0])).toEqual([
      'hook session-start --symbiont pi --credential registry',
      'hook user-prompt-submit --symbiont pi --credential registry',
      'hook prompt-recall --symbiont pi --credential registry',
      'hook stop --symbiont pi --credential registry',
      'hook session-end --symbiont pi --credential registry',
    ]);
    for (const line of hooks) {
      const payload = JSON.parse(line.split(' stdin=')[1]!);
      expect(payload).toMatchObject({ transcript_path: transcript, session_id: '0192f1a2-3b4c-7d8e-9f00-112233445566', cwd: root });
    }
    expect(JSON.parse(hooks[1]!.split(' stdin=')[1]!).prompt).toBe('hello pi');
  });

  it('lets the next Pi process resuming the session run its hooks at once after this one shuts the session down', async () => {
    const transcript = path.join(dir, 'sessions', '2026-09-19T10-00-00-000Z_0192f1a2-3b4c-7d8e-9f00-aabbccddeeff.jsonl');
    const ctx = { cwd: root, sessionManager: { getSessionFile: () => transcript } };
    const first = fakePi();
    (await loadExtension('?process=1'))(first.pi);
    await first.handlers.get('session_start')!({ type: 'session_start', reason: 'startup' }, ctx);
    await first.handlers.get('session_shutdown')!({ type: 'session_shutdown', reason: 'quit' }, ctx);
    expect(fs.existsSync(path.join(home, 'member', 'claims', ROUTING_KEY, 'pi-0192f1a2-3b4c-7d8e-9f00-aabbccddeeff.lock'))).toBe(false);

    const second = fakePi();
    (await loadExtension('?process=2'))(second.pi);
    fs.rmSync(log, { force: true });
    await second.handlers.get('session_start')!({ type: 'session_start', reason: 'resume' }, ctx);
    await second.handlers.get('before_agent_start')!({ type: 'before_agent_start', prompt: 'again', systemPrompt: '' }, ctx);
    expect(calls().filter((line) => line.startsWith('hook ')).map((line) => line.split(' ')[1])).toEqual(['session-start', 'user-prompt-submit']);
  });

  it('calls a tool with its params, not the call id, answers Pi\'s content shape, and throws when the tool refuses', async () => {
    const factory = await loadExtension();
    const { handlers, tools, pi } = fakePi();
    factory(pi);
    await handlers.get('session_start')!({ type: 'session_start', reason: 'startup' }, { cwd: root, sessionManager: { getSessionFile: () => undefined } });

    expect([...tools.keys()]).toEqual(['myco_search', 'myco_fail']);
    expect(tools.get('myco_search')!.label).toBe('myco_search');
    const answer = await tools.get('myco_search')!.execute('call-123', { query: 'why' }, undefined, undefined, {});
    expect(answer.content).toEqual([{ type: 'text', text: '{"hits":1}' }]);
    const toolCall = calls().find((line) => line.startsWith('tool call myco_search'))!;
    expect(toolCall).toContain('--input {"query":"why"}');
    expect(toolCall).not.toContain('call-123');
    await expect(tools.get('myco_fail')!.execute('call-124', {}, undefined, undefined, {})).rejects.toThrow('no spore has that id');

    fs.writeFileSync(path.join(home, 'bin', 'myco'), "#!/bin/sh\necho 'not an envelope'\n");
    await expect(tools.get('myco_search')!.execute('call-125', {}, undefined, undefined, {})).rejects.toThrow('its answer could not be read');
    fs.rmSync(path.join(home, 'bin', 'myco'));
    fs.writeFileSync(path.join(home, 'runtime.command'), path.join(home, 'bin', 'myco'));
    await expect(tools.get('myco_search')!.execute('call-126', {}, undefined, undefined, {})).rejects.toThrow('could not be started on this machine (ENOENT)');
  });

  it('says once, in the refusal\'s words alone, that the tools could not be listed, captures meanwhile, and registers them once a whole list answers', async () => {
    const said: string[] = [];
    const stderr = spyOn(process.stderr, 'write').mockImplementation(((line: string) => { said.push(line); return true; }) as never);
    try {
      const transcript = path.join(dir, 'sessions', '2026-09-19T10-00-00-000Z_0192f1a2-3b4c-7d8e-9f00-ddeeff001122.jsonl');
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, '{"type":"session","version":3,"id":"0192f1a2-3b4c-7d8e-9f00-ddeeff001122"}\n');
      const { handlers, tools, pi } = fakePi();
      (await loadExtension('?unlisted'))(pi);
      const start = () => handlers.get('session_start')!({ type: 'session_start', reason: 'startup' }, { cwd: root, sessionManager: { getSessionFile: () => transcript } });
      for (const answer of [
        '{"ok":false,"error":{"code":"unauthorized","message":"this machine was signed out"}}',
        '{"ok":false,"error":{"code":"unauthorized","message":"this machine was signed out"}}',
        '{"ok":true,"result":[{"name":"myco_search"},{}]}',
      ]) {
        fs.writeFileSync(path.join(dir, 'list-answer'), answer);
        await start();
        expect(tools.size).toBe(0);
      }
      fs.rmSync(path.join(dir, 'list-answer'));
      await start();
      expect([...tools.keys()]).toEqual(['myco_search', 'myco_fail']);
      const notices = said.filter((line) => line.includes('tools are not available'));
      expect(notices).toEqual([expect.stringContaining('this machine was signed out')]);
      expect(said.join('')).not.toContain(SENTINEL);
      expect(calls().filter((line) => line.startsWith('hook session-start'))).toHaveLength(4);
    } finally { stderr.mockRestore(); }
  });

  it('marks itself active for a global Myco extension only once registered with a runnable binary', async () => {
    const factory = await loadExtension();
    factory(fakePi().pi);
    expect((globalThis as Record<symbol, unknown>)[MEMBER_FLAG]).toBe(process.cwd());

    delete (globalThis as Record<symbol, unknown>)[MEMBER_FLAG];
    fs.rmSync(path.join(home, 'bin', 'myco'));
    factory(fakePi().pi);
    expect((globalThis as Record<symbol, unknown>)[MEMBER_FLAG]).toBeUndefined();
  });
});
