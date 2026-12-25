/**
 * Gate: a handler reads only the arguments its tool's schema declares.
 *
 * `validateInput` refuses any key a definition does not name, so an argument a
 * handler reads without declaring is one no caller can ever pass: the handler's
 * branch is dead and the feature it implements is unreachable. For typed handlers, every key of the registered input
 * schema must be declared. For other handlers, check every key read off `input`.
 *
 * Reads are found by the spellings the handlers use — `input.<key>`,
 * `input['<key>']`, `input[<CONSTANT>]`, and `input[<loopVar>]` over an
 * adjacent `[...] as const` list — and through every `context.ts` helper the
 * handler calls, transitively. A spelling this scan cannot resolve fails the
 * gate rather than passing it, so a read never slips through unread.
 *
 * `input` must be a whole identifier: a preceding word character, `$`, `.` or
 * `-` means something else — a module path such as `cortex-input.js`, whose
 * extension would read as a key, or a nested `obj.input.foo`.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodMiniObject } from 'zod/mini';
import { PROJECT_PIVOT } from '@myco-server-worker/core/tool-catalogue.js';
import { TOOL_DEFINITIONS } from '@myco-server-worker/mcp/definitions.js';
import { RUN_DEFINITIONS } from '@myco-server-worker/mcp/run-definitions.js';
import { TOOL_REGISTRY, type RegistryEntry } from '@myco-server-worker/mcp/registry.js';
import { RUN_TOOL_REGISTRY } from '@myco-server-worker/mcp/run-surface.js';

const MCP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages', 'myco-server', 'src', 'mcp');
const read = (rel: string): string => fs.readFileSync(path.join(MCP_DIR, rel), 'utf8');

/** Named constants a handler may index `input` with, resolved to the key they spell. */
const CONSTANTS: Readonly<Record<string, string>> = { PROJECT_PIVOT };

/** The keys `source` reads off an `input` object; an index this scan cannot resolve is a failure, never a pass. */
function inputReads(source: string, where: string): string[] {
  const keys = new Set<string>();
  for (const m of source.matchAll(/(?<![\w$.-])input\.([A-Za-z_]\w*)/g)) keys.add(m[1]);
  for (const m of source.matchAll(/(?<![\w$.-])input\['([^']+)'\]/g)) keys.add(m[1]);
  const loops = new Map<string, string[]>();
  for (const m of source.matchAll(/for \(const (\w+) of \[([^\]]*)\] as const\)/g)) {
    loops.set(m[1], [...m[2].matchAll(/'([^']+)'/g)].map((k) => k[1]));
  }
  for (const m of source.matchAll(/(?<![\w$.-])input\[([A-Za-z_]\w*)\]/g)) {
    const spelled = CONSTANTS[m[1]];
    const looped = loops.get(m[1]);
    if (spelled !== undefined) keys.add(spelled);
    else if (looped !== undefined) for (const key of looped) keys.add(key);
    else throw new Error(`${where}: input[${m[1]}] is indexed by a name this gate does not resolve; add it to CONSTANTS or read it through an adjacent [...] as const loop`);
  }
  return [...keys].sort();
}

/** Every exported function of `context.ts` with its body, each slice checked to close exactly the brace it opened. */
function contextHelpers(contextSource: string): Map<string, string> {
  const helpers = new Map<string, string>();
  for (const m of contextSource.matchAll(/^export (?:async )?function ([A-Za-z]+)\(/gm)) {
    const start = m.index!;
    const end = contextSource.indexOf('\n}', start);
    const body = contextSource.slice(start, end + 2);
    const opened = (body.match(/\{/g) ?? []).length;
    const closed = (body.match(/\}/g) ?? []).length;
    if (opened !== closed) throw new Error(`context.ts ${m[1]}: the body slice opens ${opened} braces and closes ${closed}; the gate cannot read it`);
    helpers.set(m[1], body);
  }
  return helpers;
}

/** The keys a handler reads through the `context.ts` helpers it calls, following helpers that call helpers until no new one appears. */
function helperReads(source: string, helpers: Map<string, string>): string[] {
  const called = new Set<string>();
  let frontier = [source];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const text of frontier) {
      for (const name of helpers.keys()) {
        if (!called.has(name) && new RegExp(`\\b${name}\\(`).test(text)) { called.add(name); next.push(helpers.get(name)!); }
      }
    }
    frontier = next;
  }
  return [...called].flatMap((name) => inputReads(helpers.get(name)!, `context.ts ${name}`));
}

/** Handler function name → the module under `mcp/tools/` the registry's own source imports it from. */
function handlerModules(registrySource: string): Map<string, string> {
  const modules = new Map<string, string>();
  for (const m of read(registrySource).matchAll(/import \{([^}]+)\} from '\.\/tools\/([a-z-]+)\.js'/g)) {
    for (const name of m[1].split(',').map((s) => s.trim()).filter(Boolean)) modules.set(name, `tools/${m[2]}.ts`);
  }
  return modules;
}

/** Both surfaces, each with the registry that dispatches it and the source that imports its handlers. */
const SURFACES = [
  { what: 'served', registry: TOOL_REGISTRY as Record<string, { ops: Record<string, RegistryEntry> }>, definitions: TOOL_DEFINITIONS, source: 'registry.ts' },
  { what: 'run-only', registry: RUN_TOOL_REGISTRY as Record<string, { ops: Record<string, RegistryEntry> }>, definitions: RUN_DEFINITIONS, source: 'run-surface.ts' },
];

describe('handler arguments', () => {
  it('classifies every write input that can carry text in the shared tool schema', () => {
    const references: Record<string, string[]> = {
      myco_plans: ['id', 'session', 'session_id', 'plan_key', 'status', 'prompt_id', 'cursor'],
      myco_spores: ['id', 'status', 'agent_id', 'origin', 'cursor', 'old_spore_id', 'new_spore_id', 'expect_status',
        'source_spore_ids', 'session_id', 'prompt_id', 'provenance_kind'],
      myco_outcomes: ['kind', 'session_id', 'cursor'],
      myco_run: ['action', 'version'],
      myco_run_curation: ['keep'],
      myco_run_plans: ['plan_id', 'decision', 'superseded_by'],
      myco_run_cards: ['turn_key', 'cursor', 'revision'],
      myco_run_learning: ['turn_key', 'cursor', 'revision'],
    };
    // Each schema covers all its operations. Exclude only the inputs specific to a sibling.
    const sporeBody = ['content', 'consolidated_content', 'type', 'observation_type', 'agent_line', 'tags', 'provenance_ref'];
    const siblings: Record<string, string[]> = {
      'myco_spores.save': ['consolidated_content', 'reason'], 'myco_spores.consolidate': ['content', 'provenance_ref'],
      'myco_spores.supersede': sporeBody, 'myco_spores.obsolete': sporeBody, 'myco_spores.erase': [...sporeBody, 'reason'],
      'myco_run.report': ['key', 'value'], 'myco_run.state_set': ['summary', 'details', 'audit'],
      'myco_cortex.server_update': ['prompt'], 'myco_cortex.storage': ['prompt'], 'myco_cortex.decision_models': ['prompt'], 'myco_cortex.decisions': ['prompt'], 'myco_cortex.agents': ['prompt'],
    };
    for (const { registry, definitions } of SURFACES) for (const { name, inputSchema } of definitions) {
      const ids = new Set(['op', PROJECT_PIVOT, ...references[name] ?? []]);
      const prose = Object.entries(inputSchema.properties).filter(([, p]) =>
        !['number', 'integer', 'boolean'].includes(String(p.type))).map(([key]) => key).filter(key => !ids.has(key));
      for (const [op, entry] of Object.entries(registry[name]!.ops)) {
        if (!('handler' in entry) || entry.authorization.action === 'read') continue;
        const other = siblings[name + '.' + op] ?? [];
        expect({ name, op, fields: new Set(entry.textFields) }).toEqual({ name, op, fields: new Set(prose.filter(key => !other.includes(key))) });
      }
    }
  });

  it('serves a handler for every defined tool, and no tool the definitions do not carry', () => {
    for (const { what, registry, definitions } of SURFACES) {
      expect({ what, tools: new Set(Object.keys(registry)) }).toEqual({ what, tools: new Set(definitions.map((d) => d.name)) });
    }
  });

  it('reads only keys the tool\'s schema declares, so every branch a handler carries is one a caller can reach', () => {
    const helpers = contextHelpers(read('context.ts'));
    expect(helpers.size).toBeGreaterThan(0);

    for (const { what, registry, definitions, source } of SURFACES) {
      const modules = handlerModules(source);
      const declared = new Map<string, Set<string>>(definitions.map((d) => [String(d.name), new Set(Object.keys(d.inputSchema.properties))]));

      for (const [tool, entry] of Object.entries(registry)) {
        const handlers = new Set(Object.values(entry.ops).flatMap(op => 'handler' in op ? [op.handler] : []));
        expect({ what, tool, handlers: handlers.size > 0 }).toEqual({ what, tool, handlers: true });
        for (const fn of handlers) {
          const handler = fn.name;
          if ('inputSchema' in fn && fn.inputSchema instanceof ZodMiniObject) {
            expect(Object.keys(fn.inputSchema.shape).filter(key => !declared.get(tool)!.has(key))).toEqual([]);
            continue;
          }
          const module = modules.get(handler);
          expect({ what, tool, handler, imported: module !== undefined }).toEqual({ what, tool, handler, imported: true });
          const src = read(module!);
          const reads = new Set([...inputReads(src, module!), ...helperReads(src, helpers)]);
          const undeclared = [...reads].filter((key) => !declared.get(tool)!.has(key)).sort();
          expect({ what, tool, handler, undeclared }).toEqual({ what, tool, handler, undeclared: [] });
        }
      }
    }
  });

});
