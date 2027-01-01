import { expect, it } from 'bun:test';
import { PROJECT_PIVOT } from '@myco-server-worker/core/tool-catalogue.js';
import { TOOL_DEFINITIONS } from '@myco-server-worker/mcp/definitions.js';
import { RUN_DEFINITIONS } from '@myco-server-worker/mcp/run-definitions.js';
import { TOOL_REGISTRY, type RegistryEntry } from '@myco-server-worker/mcp/registry.js';
import { RUN_TOOL_REGISTRY } from '@myco-server-worker/mcp/run-surface.js';

type Registry = Record<string, { ops: Record<string, RegistryEntry> }>;
const SURFACES = [
  { registry: TOOL_REGISTRY as Registry, definitions: TOOL_DEFINITIONS },
  { registry: RUN_TOOL_REGISTRY as Registry, definitions: RUN_DEFINITIONS },
];

it('masks every text an agent can write through a tool, so a new field cannot store a secret as it came', () => {
  /** Inputs that name something and never carry prose. */
  const references: Record<string, string[]> = {
    myco_plans: ['id', 'session', 'session_id', 'plan_key', 'status', 'prompt_id', 'cursor'],
    myco_spores: ['id', 'status', 'agent_id', 'origin', 'cursor', 'old_spore_id', 'new_spore_id', 'expect_status',
      'source_spore_ids', 'session_id', 'prompt_id', 'provenance_kind', 'answer_type', 'answer_id', 'question_id'],
    myco_outcomes: ['kind', 'session_id', 'cursor'],
    myco_run: ['action', 'version'],
    myco_run_curation: ['keep'],
    myco_run_plans: ['plan_id', 'decision', 'superseded_by'],
    myco_run_cards: ['turn_key', 'cursor', 'revision'],
    myco_run_learning: ['turn_key', 'cursor', 'revision'],
  };
  // Each schema covers all its operations. Exclude only the inputs specific to a sibling.
  const sporeBody = ['content', 'consolidated_content', 'type', 'observation_type', 'agent_line', 'tags', 'provenance_ref'], question = ['question', 'answer_section'];
  const siblings: Record<string, string[]> = {
    'myco_spores.save': ['consolidated_content', 'reason', ...question], 'myco_spores.consolidate': ['content', 'provenance_ref', ...question],
    'myco_spores.supersede': [...sporeBody, ...question], 'myco_spores.obsolete': [...sporeBody, ...question],
    ...Object.fromEntries(['erase', 'retrieval_check_now', 'retrieval_question_remove'].map(op => ['myco_spores.' + op, [...sporeBody, 'reason', ...question]])),
    'myco_spores.retrieval_question_add': [...sporeBody, 'reason'],
    'myco_plans.receive': ['content', 'source_path', 'title', 'tags'],
    'myco_run.report': ['key', 'value'], 'myco_run.state_set': ['summary', 'details', 'audit'],
    'myco_cortex.server_update': ['prompt'], 'myco_cortex.storage': ['prompt'], 'myco_cortex.decision_models': ['prompt'], 'myco_cortex.decisions': ['prompt'], 'myco_cortex.agents': ['prompt'], 'myco_cortex.plugins': ['prompt'], 'myco_cortex.signals': ['prompt'],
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
