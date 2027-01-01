import { describe, expect, it } from 'bun:test';
import FROZEN_EXTERNAL from '../fixtures/retirement/external-tools.json';
import { isRunTool, isWriteOp, PROJECT_PIVOT, RUN_TOOLS, SERVED_TOOLS, WRITE_OPS, type AnyTool, type ServedTool } from '@myco-server-worker/core/tool-catalogue.js';
import { TOOL_DEFINITIONS } from '@myco-server-worker/mcp/definitions.js';
import { EXTERNAL_PROJECT_DESCRIPTION, EXTERNAL_TOOL_ALLOWLIST, EXTERNAL_TOOLS, externalDefinitions, externalTool, isExternalOffer } from '@myco-server-worker/mcp/external.js';
import { NO_OP, TOOL_REGISTRY } from '@myco-server-worker/mcp/registry.js';
import { ALWAYS_ALLOWED, RUN_TOOL_REGISTRY, runAllowlist, runDefinitions } from '@myco-server-worker/mcp/run-surface.js';
import { RUN_DEFINITIONS } from '@myco-server-worker/mcp/run-definitions.js';
import { TASK_TOOLS } from '@myco-server-worker/core/task-catalogue.js';

const EXCEPTED = PROJECT_PIVOT;

const byName = <T extends { name: string }>(defs: readonly T[]): Map<string, T> => new Map(defs.map((d) => [d.name, d]));

const opsOf = (def: { inputSchema: { properties: Record<string, unknown> } }): string[] | null => {
  const op = def.inputSchema.properties.op as { enum?: readonly unknown[] } | undefined;
  return op?.enum ? op.enum.filter((v): v is string => typeof v === 'string') : null;
};

describe('tool parity', () => {
  it('answers or names every op a tool declares, marks exactly the ones that write, and says so to the caller', () => {
    for (const def of [...TOOL_DEFINITIONS, ...RUN_DEFINITIONS]) {
      const ops = opsOf(def) ?? [NO_OP];
      const registered = (isRunTool(def.name) ? RUN_TOOL_REGISTRY[def.name] : TOOL_REGISTRY[def.name as ServedTool]).ops;
      expect([def.name, Object.keys(registered).sort()]).toEqual([def.name, [...ops].sort()]);
      // A run's closing report is marked as no write, so that a dry run files it too.
      const reports = (op: string) => def.name === ALWAYS_ALLOWED.tool && op === ALWAYS_ALLOWED.op;
      const writing = Object.keys(registered).filter((op) => 'handler' in registered[op]! && !reports(op) && !['read', 'admin.read'].includes(String(registered[op]!.authorization.action)));
      expect([def.name, writing.sort()]).toEqual([def.name, [...WRITE_OPS[def.name as AnyTool] ?? []].sort()]);
      const writes = ops.some((op) => isWriteOp(def.name as AnyTool, op));
      expect({ tool: def.name, writes, readOnlyHint: def.annotations?.readOnlyHint }).toEqual({ tool: def.name, writes, readOnlyHint: !writes });
    }
  });

  it('serves the external surface the frozen contract declares: the same (tool, op) allowlist, every entry a registry key, and the listed definitions exactly the allowlisted names', () => {
    const entries = (list: Readonly<Record<string, ReadonlySet<string>>>) => Object.entries(list).map(([tool, ops]) => [tool, [...ops].sort()]).sort();
    const frozen = Object.fromEntries(Object.entries(FROZEN_EXTERNAL).map(([tool, ops]) => [tool, new Set(ops)]));
    expect(entries(EXTERNAL_TOOL_ALLOWLIST)).toEqual(entries(frozen));
    for (const [tool, ops] of Object.entries(EXTERNAL_TOOL_ALLOWLIST)) {
      expect({ tool, served: (SERVED_TOOLS as readonly string[]).includes(tool) }).toEqual({ tool, served: true });
      const entry = TOOL_REGISTRY[tool as ServedTool];
      for (const op of ops) expect({ tool, op, keyed: op === NO_OP ? entry.defaultOp === null && NO_OP in entry.ops : op in entry.ops }).toEqual({ tool, op, keyed: true });
    }
    expect(externalDefinitions().map((d) => d.name).sort()).toEqual([...EXTERNAL_TOOLS].sort());
    const served = byName(TOOL_DEFINITIONS);
    for (const d of externalDefinitions()) {
      const op = d.inputSchema.properties.op as { enum?: readonly unknown[] } | undefined;
      const offered = op?.enum === undefined ? null : [...op.enum].sort();
      const tool = externalTool(d.name), ops = [...EXTERNAL_TOOL_ALLOWLIST[tool]!].filter((name) => isExternalOffer(d.name, name)).sort();
      expect({ tool: d.name, offered, readOnly: d.annotations?.readOnlyHint })
        .toEqual({ tool: d.name, offered: op?.enum === undefined ? null : ops, readOnly: !ops.some((name) => isWriteOp(tool as AnyTool, name)) });
      if (d.name === 'myco_spores') expect([d, served.get(tool)!].map((each) => each.annotations?.destructiveHint)).toEqual([false, true]);
      // Read through the shared key: spelling it here would pass vacuously the
      // moment the key moved, which is the direction this narrowing fails in.
      const pivot = d.inputSchema.properties[EXCEPTED] as { description?: string } | undefined;
      expect({ tool: d.name, declared: pivot !== undefined, pivot: pivot?.description ?? null })
        .toEqual({ tool: d.name, declared: true, pivot: EXTERNAL_PROJECT_DESCRIPTION });
      // Every definition, served or member-side, carries the schema this reads.
      const rest = (def: { annotations?: object; inputSchema: { required?: readonly string[]; properties: Record<string, unknown> } }): object => {
        const { op: _op, [EXCEPTED]: _pivot, question: _question, answer_type: _type, answer_id: _id, answer_section: _section, question_id: _kept, ...properties } = def.inputSchema.properties;
        return { ...def, ...(tool === 'myco_spores' ? { name: tool, description: null, inputRepair: null } : {}), annotations: { ...def.annotations, readOnlyHint: null, destructiveHint: null }, inputSchema: { ...def.inputSchema, required: tool === 'myco_spores' ? null : def.inputSchema.required, properties } };
      };
      expect({ tool: String(d.name), rest: rest(d) }).toEqual({ tool: String(d.name), rest: rest(served.get(tool)!) });
    }
  });

  it('says to every caller that guidance is read without writing, and which spore tool writes', () => {
    const hints = (defs: readonly { name: string; annotations?: object }[]) => Object.fromEntries(defs.filter(({ name }) => /^myco_(cortex|spores)/.test(name)).map((d) => [d.name, d.annotations]));
    const reads = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, writes = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
    expect(hints(TOOL_DEFINITIONS)).toEqual({ myco_cortex: reads, myco_spores: { ...writes, destructiveHint: true } });
    expect(hints(externalDefinitions())).toEqual({ myco_cortex: reads, myco_spores: { ...writes, readOnlyHint: true }, myco_spores_write: writes });
    expect(hints(runDefinitions(runAllowlist(TASK_TOOLS['extract-curate'], { dryRun: false })))).toEqual({ myco_spores: writes });
  });

  it('gives a run none of a member\'s own surface, and a dry run every read but no write', () => {
    expect(RUN_TOOLS.filter((t) => (SERVED_TOOLS as readonly string[]).includes(t))).toEqual([]);
    const live = runAllowlist(TASK_TOOLS['extract-curate'], { dryRun: false });
    expect([...live.get('myco_spores')!].sort()).toEqual(['consolidate', 'obsolete', 'save', 'supersede']);
    // `report` stays: the close gate reads it whether or not the run wrote anything.
    const dry = runAllowlist(TASK_TOOLS['extract-curate'], { dryRun: true });
    expect([...dry.get('myco_spores') ?? []]).toEqual([]);
    expect([...dry.get('myco_run')!].sort()).toEqual([ALWAYS_ALLOWED.op, 'state_get']);
  });
});
