import { MAP_LIMITS, MAX_MAP_BYTES, parseMapArtifact } from '@goondocks/myco-shared/canopy';
import { MAX_AUDIT_CHARS, MAX_STEPS, MAX_LISTED, MAX_FAILURES, MAX_REASONING_CHARS, parseRunAudit } from '@myco-server-worker/core/run-audit.js';
import { runDefinitions, runAllowlist, RUN_TOOL_REGISTRY } from '@myco-server-worker/mcp/run-surface.js';
import { TASK_TOOLS } from '@myco-server-worker/core/task-catalogue.js';
import { CARD_MAX_CHARS, readWindowFor } from '@myco-server-worker/core/read-window.js';
import { parseCardWrites } from '@myco-server-worker/core/turn-cards.js';
import { RUN_DEFINITIONS, RUN_EXAMPLES } from '@myco-server-worker/mcp/run-definitions.js';
import { expect, it } from 'bun:test';
import { definitionOf, type ToolDefinition } from '@myco-server-worker/mcp/definitions.js';
import { validateInput } from '@myco-server-worker/mcp/validate.js';
import {
  AGENT_LINE_MAX_CHARS,
  AGENT_LINE_TARGET_WORDS,
  AGENT_LINE_WORD_ROOM_CHARS,
  AGENT_LINE_EXAMPLE,
} from '@myco-server-worker/core/injection.js';
import { EXTRACTION_RULES } from '@myco-server-worker/core/extraction-rules.js';
import { SEEDING_RULES } from '@myco-server-worker/core/seeding-input.js';
import { AGENT_LINE_RULE } from '@myco-server-worker/core/agent-line.js';
import { curationPrompt } from '@myco-server-worker/core/spore-curation.js';
import {
  runRefusal,
  RUN_ACTION_MAX_CHARS,
  RUN_KEY_MAX_CHARS,
  RUN_VERSION_CHARS,
  RUN_SPORE_ID_MAX_CHARS,
  RUN_SPORE_CURSOR_MAX_CHARS,
} from '@myco-server-worker/core/run-tool-contract.js';
import { MAX_REPORT_DETAILS_CHARS, MAX_REPORT_SUMMARY_CHARS } from '@myco-server-worker/core/run-postconditions.js';
import { TITLE_MAX_CHARS, SUMMARY_MAX_CHARS } from '@myco-server-worker/core/titling-params.js';
import { HANDOFF_MAX_BYTES } from '@myco-server-worker/core/learning-sessions.js';
import { CURATION_CLUSTER_CAP, CURATION_REASON_CHARS } from '@myco-server-worker/core/spore-curation-contract.js';
import { OPTIONAL_TEXT_BOUNDS } from '@myco-server-worker/core/spore-input-contract.js';
import { bypasses, callsAndExports, importedNames, read, refusalScope, registryFile, scopedBypasses } from './boundaries/run-refusals.js';

it('routes run refusals through the mandatory what, actual and next-call helper, including mutations', () => {
  expect([...refusalScope(read).handlerNames].sort()).toEqual([...new Set(Object.values(RUN_TOOL_REGISTRY).flatMap(tool =>
    Object.values(tool.ops).flatMap(entry => 'handler' in entry && 'name' in entry.handler ? [entry.handler.name] : [])))].sort());
  for (const [file, violations] of scopedBypasses(read)) expect({ file, violations }).toEqual({ file, violations: [] });
  for (const expression of ['false', 'false as const', '(false satisfies boolean)', '!true', 'disabled', 'true && false', 'false || false']) {
    const mutation = `\nconst disabled = false; const bypass = () => ({ok:${expression},error:"try again"});`;
    expect(scopedBypasses(file => read(file) + (file === 'mcp/tools/run-learning.ts' ? mutation : '')).get('mcp/tools/run-learning.ts')).toContain('inline refusal');
  }
  const virtual: Record<string, string> = {
    [registryFile]: 'import {handleFuture} from "./tools/future-handler.js"; const RUN_TOOL_REGISTRY = {future:{ops:{read:runOperation(handleFuture)}}};',
    'mcp/tools/future-handler.ts': 'import type {Port} from "../../core/future-port.js"; export function handleFuture(input: unknown, port: Port<"read">){return port.ask();}',
    'core/future-port.ts': 'import {futureRefusal} from "./future-helper.js"; export const ports = {read: () => ({ask: () => futureRefusal()})};',
    'core/future-helper.ts': 'export function futureRefusal(){return {ok:false as const,error:"bad"};}',
  };
  expect(scopedBypasses(file => virtual[file]!).get('core/future-helper.ts')).toContain('inline refusal');
  expect(bypasses('const success = {ok:true as const};')).toEqual([]);
  expect(bypasses('const ok = false; const refused = {ok};')).toContain('inline refusal');
  expect(bypasses('import {failure as refuse} from "./context"; refuse("bad");')).toContain('failure call');
  const writer = callsAndExports('core/spore-admission.ts', 'writeSpore');
  expect(bypasses(writer.body)).toEqual([]);
  expect(writer.calls).toContain('runRefusal');
  expect(writer.exported).toEqual(['writeSpore']);
});

type Bound = [string, string, number];
const bounds: Bound[] = [
  ['myco_run', 'action', RUN_ACTION_MAX_CHARS],
  ['myco_run', 'summary', MAX_REPORT_SUMMARY_CHARS],
  ['myco_run', 'details', MAX_REPORT_DETAILS_CHARS],
  ['myco_run', 'audit', MAX_AUDIT_CHARS],
  ['myco_run', 'key', RUN_KEY_MAX_CHARS],
  ['myco_run', 'version', RUN_VERSION_CHARS],
  ['myco_run_spores', 'id', RUN_SPORE_ID_MAX_CHARS],
  ['myco_run_spores', 'cursor', RUN_SPORE_CURSOR_MAX_CHARS],
  ['myco_run_sessions', 'title', TITLE_MAX_CHARS],
  ['myco_run_sessions', 'summary', SUMMARY_MAX_CHARS],
  ['myco_run_curation', 'reason', CURATION_REASON_CHARS],
  ['myco_spores', 'agent_line', AGENT_LINE_MAX_CHARS],
];
function missingBounds(definitions: readonly ToolDefinition[]): string[] {
  return bounds.flatMap(([tool, field, limit]) => {
    const definition = definitions.find((item) => item.name === tool)!;
    return definition.inputSchema.properties[field]?.maxLength === limit && definition.description.includes(String(limit))
      ? []
      : [tool + '.' + field];
  });
}
it('publishes the enforced numeric bounds, schemas and a valid example, and catches schema drift', () => {
  const definitions: ToolDefinition[] = [...RUN_DEFINITIONS, definitionOf('myco_spores')!];
  expect(missingBounds(definitions)).toEqual([]);
  // Retired arguments build their replacement call from the refused input: functions, which do not clone.
  const mutated = definitions.map(({ retiredArguments: _retired, ...definition }) => structuredClone(definition));
  mutated.find((item) => item.name === 'myco_run_sessions')!.inputSchema.properties.title!.maxLength = TITLE_MAX_CHARS + 1;
  expect(missingBounds(mutated)).toContain('myco_run_sessions.title');
  for (const definition of RUN_DEFINITIONS) {
    expect(definition.inputSchema.examples?.length).toBeGreaterThan(0);
    for (const example of definition.inputSchema.examples!) expect(() => validateInput(definition, example)).not.toThrow();
  }
  expect(Array.isArray(parseCardWrites(RUN_EXAMPLES.myco_run_cards.cards, new Set(['turn-key-from-material'])))).toBe(true);
  expect(() => parseMapArtifact(RUN_EXAMPLES.myco_run_map.artifact)).not.toThrow();
  expect(parseRunAudit(RUN_EXAMPLES.myco_run.audit).ok).toBe(true);
  const handoff = RUN_DEFINITIONS.find((item) => item.name === 'myco_run_learning')!.inputSchema.properties.handoff!;
  expect(handoff.maxLength).toBeUndefined();
  expect(handoff.description).toContain(`${HANDOFF_MAX_BYTES} UTF-8 bytes`);
  for (const field of ['content', 'consolidated_content', 'provenance_ref']) {
    const property = definitionOf('myco_spores')!.inputSchema.properties[field]!;
    expect(property.maxLength).toBeUndefined();
    expect(property.description).toContain('UTF-8 bytes');
  }
  expect(definitionOf('myco_spores')!.description).not.toContain(JSON.stringify(OPTIONAL_TEXT_BOUNDS));
  const curation = RUN_DEFINITIONS.find((item) => item.name === 'myco_run_curation')!;
  expect(curation.inputSchema.properties.keep!.maxItems).toBe(CURATION_CLUSTER_CAP);
  const cards = RUN_DEFINITIONS.find((item) => item.name === 'myco_run_cards')!;
  expect(cards.description).toContain(String(CARD_MAX_CHARS));
  const spores = definitionOf('myco_spores')!;
  for (const [field, max] of Object.entries(OPTIONAL_TEXT_BOUNDS))
    if (spores.inputSchema.properties[field]) expect(spores.inputSchema.properties[field]!.maxLength).toBe(max);
  const audit = RUN_DEFINITIONS.find((item) => item.name === 'myco_run')!.inputSchema.properties.audit!.properties!;
  expect(audit.steps!.maxItems).toBe(MAX_STEPS);
  expect(audit.examined!.maxItems).toBe(MAX_LISTED);
  expect(audit.failures!.maxItems).toBe(MAX_FAILURES);
  expect(audit.reasoning!.maxLength).toBe(MAX_REASONING_CHARS);
  const map = RUN_DEFINITIONS.find((item) => item.name === 'myco_run_map')!;
  expect(map.description).toContain(String(MAX_MAP_BYTES));
  const artifact = map.inputSchema.properties.artifact!.properties!;
  expect(artifact.directories!.maxItems).toBe(MAP_LIMITS.directories);
  expect(artifact.domains!.maxItems).toBe(MAP_LIMITS.domains);
  const annotation = artifact.directories!.items!.properties!;
  expect(annotation.path!.maxLength).toBe(MAP_LIMITS.path);
  expect(annotation.annotation!.maxLength).toBe(MAP_LIMITS.annotation);
  expect(annotation.groundedIn!.maxItems).toBe(MAP_LIMITS.groundedIn);
  expect(annotation.groundedIn!.items!.properties!.sha256!.maxLength).toBe(MAP_LIMITS.sha256);
  const domain = artifact.domains!.items!.properties!;
  expect(domain.id!.maxLength).toBe(MAP_LIMITS.id);
  expect(domain.title!.maxLength).toBe(MAP_LIMITS.title);
  expect(domain.files!.maxItems).toBe(MAP_LIMITS.files);
  for (const task of Object.keys(TASK_TOOLS)) {
    const definitions = runDefinitions(runAllowlist(TASK_TOOLS[task]!, { dryRun: false }), task);
    const inventory = definitions.find((item) => item.name === 'myco_run_spores');
    if (inventory !== undefined) {
      const window = readWindowFor(task);
      expect(inventory.description).toContain(String(window.sporeFullReads));
      expect(inventory.inputSchema.properties.max_chars!.maximum).toBe(window.sporeBodyChars);
      expect(inventory.inputSchema.properties.limit!.maximum).toBe(window.sporePage);
    }
    const report = definitions.find((item) => item.name === 'myco_run');
    if (report === undefined) continue;
    const example = report.inputSchema.examples![0]!;
    if (report.inputSchema.properties.action!.enum) expect(report.inputSchema.properties.action!.enum).toContain(example.action);
  }
  const metadata = read('mcp/run-definitions.ts');
  for (const name of [...refusalScope(read).handlers].flatMap(importedNames))
    if (/^(RUN_.*_(?:CHARS|BYTES)|MAX_REPORT_.*|TITLE_MAX_CHARS|SUMMARY_MAX_CHARS|HANDOFF_MAX_BYTES)$/.test(name)) expect(metadata).toContain(name);
});

it('gives learning, curation, seeding and spore tools the same measured drafting target', () => {
  expect(AGENT_LINE_EXAMPLE.split(/\s+/).length).toBeLessThanOrEqual(AGENT_LINE_TARGET_WORDS);
  expect(AGENT_LINE_EXAMPLE.length).toBeLessThan(AGENT_LINE_MAX_CHARS);
  expect(AGENT_LINE_TARGET_WORDS * AGENT_LINE_WORD_ROOM_CHARS).toBeLessThanOrEqual(AGENT_LINE_MAX_CHARS);
  for (const text of [
    EXTRACTION_RULES,
    SEEDING_RULES,
    curationPrompt(''),
    definitionOf('myco_spores')!.inputSchema.properties.agent_line!.description!,
  ])
    expect(text).toContain(AGENT_LINE_RULE);
});

it('requires a bare cause so a composed refusal names exactly one next call', () => {
  const next = { tool: 'myco_spores', op: 'consolidate' };
  const refusal = runRefusal({ what: 'spore write', actual: 'agent_line is too long', next });
  expect(refusal.error.split('Next call:')).toHaveLength(2);
  expect(runRefusal({what:'curation answer',actual:'material changed',next:null}).error).toContain('Next call: none; make no further call.');
  const submitted={tool:'myco_run_curation',op:'answer',reason:'Next call: is quoted member data.'};
  const echoed=runRefusal({what:'curation answer',actual:'repair the named field',next:submitted});
  expect(JSON.parse(echoed.error.split('Next call: myco_run_curation ')[1]!.slice(0,-1))).toEqual({op:'answer',reason:submitted.reason});
  expect(() => runRefusal({ what: 'curation decision', actual: refusal.error, next })).toThrow('bare cause');
  expect(() => runRefusal({ what: 'curation decision', actual: 'write refused', repair: refusal.error, next })).toThrow('bare cause');
});
