/**
 * Cross-package pins between the member and the worker. The two live under
 * separate npm roots and share no module, so every value both sides must agree
 * on is asserted here against the worker's own exports.
 */
import { describe, expect, it } from 'bun:test';
import { MAX_BLOB_BYTES, MIN_COMPAT_MEMBER_PROTOCOL, PROTOCOL_HEADER as SERVER_PROTOCOL_HEADER, SERVER_PROTOCOL } from '@myco-server-worker/constants.js';
import { CLASSIFIERS, UNAVAILABLE } from '@myco-server-worker/telemetry.js';
import { JOIN_PATH as SERVER_JOIN_PATH } from '@myco-server-worker/constants.js';
import { ENROLLMENT_KEY_PATTERN as SERVER_ENROLLMENT_KEY_PATTERN } from '@myco-server-worker/auth/enrollment.js';
import { CHANNELS as SERVER_CHANNELS, MAX_PAYLOAD_BYTES, PRODUCER_GRAMMAR } from '@myco-server-worker/ingest/envelope.js';
import { KINDS, kindSpec, PROMPT_ORIGINS as SERVER_PROMPT_ORIGINS } from '@myco-server-worker/ingest/kinds.js';
import { FEATURE_FIELDS, FEATURE_KINDS, MEMBER_KINDS } from '@goondocks/myco-shared/member-protocol';
import { CaptureRuleSchema } from '@goondocks/myco-shared/capture-rule-schema';
import { ENROLLMENT_KEY_PATTERN, JOIN_PATH, REFUSAL_SUBJECT, MEMBER_CODES, MEMBER_INLINE_TEXT_MAX_BYTES, MEMBER_PROTOCOL, PROTOCOL_HEADER, RETIRED_SERVER_CODES, TRANSCRIPT_SLICE_BYTES } from '@myco/member/constants.js';
import { BOUNDS, OUTBOUND_CHANNELS, producerIdentifier, wireOrigin } from '@myco/member/envelope.js';
import { HOOK_CONFIG } from '@myco/hooks/hook-config.generated.js';
import { getPluginVersion } from '@myco/version.js';

/** Where each member bound lands in the worker catalogue: [kind, field]. */
const BOUND_FIELDS: Record<keyof typeof BOUNDS, [string, string] | [string, string, 'item']> = {
  agent: ['session.start', 'agent'],
  branch: ['session.start', 'branch'],
  projectName: ['session.start', 'projectName'],
  originPath: ['session.start', 'originPath'],
  parentReason: ['session.start', 'parentReason'],
  toolName: ['tool.use', 'toolName'],
  output: ['tool.use', 'output'],
  errorMessage: ['tool.failure', 'errorMessage'],
  agentType: ['subagent.start', 'agentType'],
  trigger: ['compaction.pre', 'trigger'],
  message: ['notification', 'message'],
  level: ['notification', 'level'],
  threadLabel: ['prompt', 'threadLabel'],
  title: ['plan', 'title'],
  sessionTitle: ['session.end', 'title'],
  sessionSummary: ['session.end', 'summary'],
  description: ['attachment', 'description'],
  fileItem: ['tool.use', 'filesAffected', 'item'],
  tagItem: ['plan', 'tags', 'item'],
};

/**
 * What the worker judges final about a record's own shape, per member
 * protocol: the channels, and per kind its required fields, its enum values
 * and its exactly-one, at-most-one and further field pairs; and the kinds a member ships.
 * A kind a Deployment does not know is held rather than dropped, so a member
 * shipping one before its Deployment knows it holds that session's capture. A record outside any of them is
 * refused `invalid_field` and dropped, never held. One with a field the
 * Deployment does not know is held, and the session's later events with it, so a field
 * added to a kind goes in `FEATURE_FIELDS`, never in `optional`. A member that widens one of
 * these, or a worker that adds a required field, would have its records
 * dropped by the other side at the same protocol, so the change is a member
 * protocol bump and a new row here, never an edit of an existing row.
 *
 * A protocol row also admits ADVERTISED kinds and optional fields. A field
 * shipped only to an advertising Deployment has its feature, kind, optional
 * status and bound pinned separately in `featureFields`; the base
 * required-field pins still cover it. An advertised kind
 * (`featureKinds`): a kind the worker names as a feature on every answer, and
 * a member ships only to a Deployment that names it. No member at the row's
 * protocol sends it unasked, so cataloguing it refuses nothing that member
 * sent before; it is never among `memberKinds`, which a member ships to any
 * Deployment of the protocol.
 */
const FINAL_SHAPE_BY_PROTOCOL: Record<number, { memberKinds: readonly string[]; featureKinds: readonly string[]; featureFields: Record<string, unknown>; channels: readonly string[]; kinds: Record<string, unknown> }> = {
  1: {
    memberKinds: [
      'attachment', 'compaction.post', 'compaction.pre', 'error', 'notification', 'plan', 'prompt', 'response', 'session.end',
      'session.start', 'stop.failure', 'subagent.start', 'subagent.stop', 'task.completed', 'tool.failure', 'tool.use', 'transcript.segment',
    ],
    featureKinds: ['context.delivered', 'turn'],
    featureFields: {
      'launch-parent': {
        'session.start': { launchParentSessionId: { required: false, bound: { type: 'sessionId' } } },
      },
      'myco-tool-result': {
        'tool.use': { mycoResult: { required: false, bound: { type: 'mycoResult', maxBytes: 8192 } } },
      },
      'project-name': {
        'session.start': { projectName: { required: false, bound: { type: 'string', max: 200 } } },
      },
      'started-with': {
        'session.start': { startedWith: { required: false, bound: { type: 'stringArray', maxItems: 8, maxItem: 256 } } },
      },
      'tool-result-reason': {
        'tool.failure': { resultReason: { required: false, bound: { type: 'enum', values: ['reported', 'no_result', 'pending_limit'] } } },
        'tool.use': { resultReason: { required: false, bound: { type: 'enum', values: ['reported', 'no_result', 'pending_limit'] } } },
      },
    },
    channels: ['cli', 'http', 'import'],
    kinds: {
      'attachment': { required: ['attachmentId', 'blob'], optional: ['description', 'originPath', 'promptId'], enums: {} },
      'compaction.post': { required: [], optional: ['blob', 'summary', 'trigger'], enums: {}, atMostOne: ['summary', 'blob'] },
      'context.delivered': { sourceKeys: ['renderedToolCallKey'], required: [], optional: ['answerId', 'receiptId', 'renderedIn', 'renderedScheme', 'renderedScopeReason', 'renderedToolCallKey', 'sessionRecord'], enums: {
        renderedScheme: ['claude-v1', 'codex-turn-v1', 'hook-mint-v1', 'legacy-v1', 'member-transcript-v1', 'offset-v1', 'stamp-or-offset-v1'],
        renderedScopeReason: ['absent_key', 'scheme', 'steering', 'transcript_only'], sessionRecord: ['plan-nudge'] },
        pairs: [{ fields: ['receiptId', 'answerId', 'sessionRecord'], rule: 'at-least-one' }, { fields: ['renderedIn', 'renderedScopeReason'], rule: 'exactly-one' }] },
      'compaction.pre': { required: [], optional: ['blob', 'summary', 'trigger'], enums: {}, atMostOne: ['summary', 'blob'] },
      'error': { required: ['message'], optional: ['data', 'level'], enums: {} },
      'notification': { required: ['message'], optional: ['data', 'level'], enums: {} },
      'plan': { required: ['planKey'], optional: ['blob', 'content', 'originPath', 'promptId', 'source', 'status', 'tags', 'title'], enums: { source: ['path', 'save', 'tag'], status: ['abandoned', 'active', 'completed', 'in_progress'] }, exactlyOne: ['content', 'blob'] },
      'prompt': { required: ['origin', 'promptId'], optional: ['blob', 'claim', 'notice', 'originSessionId', 'parentPromptId', 'promptKeyHash', 'promptKind', 'sourceKey', 'sourceRecord', 'sourceThread', 'text', 'threadId', 'threadLabel'], enums: { origin: ['agent_dispatch', 'hook_injected', 'system', 'unknown', 'user'] }, exactlyOne: ['text', 'blob'] },
      'response': { required: ['responseId'], optional: ['blob', 'promptId', 'text'], enums: {}, exactlyOne: ['text', 'blob'] },
      'session.end': { required: [], optional: ['branch', 'dirty', 'endedAt', 'headSha', 'summary', 'title'], enums: {} },
      'session.start': { required: ['agent'], optional: ['branch', 'headSha', 'originPath', 'parentReason', 'parentSessionId', 'startedAt'], enums: {} },
      'stop.failure': { required: [], optional: ['data', 'message'], enums: {} },
      'subagent.start': { required: ['subagentId'], optional: ['agentType', 'parentPromptId'], enums: {} },
      'subagent.stop': { required: ['subagentId'], optional: ['agentType', 'parentPromptId'], enums: {} },
      'task.completed': { required: [], optional: ['data', 'message'], enums: {} },
      'tool.failure': { required: ['errorMessage', 'success', 'toolCallId', 'toolName'], optional: ['blob', 'canopyInjectionTokens', 'durationMs', 'filesAffected', 'input', 'mycoOp', 'mycoTool', 'nested', 'output', 'outputBlob', 'promptId', 'reportedError'], enums: {}, exactlyOne: ['input', 'blob'], atMostOne: ['output', 'outputBlob'] },
      'tool.use': { required: ['success', 'toolCallId', 'toolName'], optional: ['blob', 'canopyInjectionTokens', 'durationMs', 'filesAffected', 'input', 'mycoOp', 'mycoTool', 'nested', 'output', 'outputBlob', 'promptId', 'reportedError'], enums: {}, exactlyOne: ['input', 'blob'], atMostOne: ['output', 'outputBlob'] },
      'transcript.segment': { required: ['baseOffset', 'blob', 'length', 'transcriptId'], optional: ['agent', 'headHash', 'originPath', 'role'], enums: { role: ['primary', 'subagent'] } },
      'turn': { required: ['phase'], optional: ['branch', 'dirty', 'headSha', 'promptId'], enums: { phase: ['end', 'start'] } },
    },
  },
};

/** The worker's final-shape judgements, read from its own catalogue. */
function finalShape(): unknown {
  const kinds = Object.fromEntries([...KINDS].sort((a, b) => a.name.localeCompare(b.name)).map((spec) => {
    const required = Object.entries(spec.fields).filter(([, f]) => f.required === true).map(([field]) => field).sort();
    const featured = Object.values(FEATURE_FIELDS).filter(({ kinds: carried }) => (carried as readonly string[]).includes(spec.name)).map(({ field }) => field);
    const optional = Object.entries(spec.fields).filter(([field, f]) => f.required !== true && !featured.includes(field)).map(([field]) => field).sort();
    const enums = Object.fromEntries(Object.entries(spec.fields)
      .filter(([field]) => !featured.includes(field))
      .flatMap(([field, f]) => (f.bound.type === 'enum' ? [[field, [...f.bound.values].sort()] as const] : []))
      .sort(([a], [b]) => a.localeCompare(b)));
    const sourceKeys = Object.entries(spec.fields).filter(([, field]) => field.bound.type === 'sourceKey').map(([name]) => name).sort();
    return [spec.name, { ...(sourceKeys.length ? { sourceKeys } : {}), required, optional, enums, ...(spec.exactlyOne ? { exactlyOne: [...spec.exactlyOne] } : {}), ...(spec.atMostOne ? { atMostOne: [...spec.atMostOne] } : {}), ...(spec.pairs ? { pairs: spec.pairs.map((p) => ({ fields: [...p.fields], rule: p.rule })) } : {}) }];
  }));
  const featureFields = Object.fromEntries(Object.entries(FEATURE_FIELDS).map(([feature, { kinds: carried, field: name }]) => [feature,
    Object.fromEntries(carried.map(kind => {
      const field = kindSpec(kind)?.fields[name];
      return [kind, { [name]: field === undefined ? null : { required: field.required === true, bound: field.bound } }];
    }))]));
  return { channels: [...SERVER_CHANNELS].sort(), kinds, featureFields };
}

describe('member ↔ worker pins', () => {
  it('MEMBER_PROTOCOL is inside the server window', () => {
    expect(MEMBER_PROTOCOL).toBeGreaterThanOrEqual(MIN_COMPAT_MEMBER_PROTOCOL);
    expect(MEMBER_PROTOCOL).toBeLessThanOrEqual(SERVER_PROTOCOL);
    expect(PROTOCOL_HEADER).toBe(SERVER_PROTOCOL_HEADER);
  });

  it('changes what the worker judges final about a record\'s shape only with a member protocol bump: channels, required fields, enum values and field pairs are pinned per protocol', () => {
    const workerShape = (protocol: number) => {
      const { memberKinds: _memberKinds, featureKinds: _featureKinds, ...shape } = FINAL_SHAPE_BY_PROTOCOL[protocol] ?? { memberKinds: [], featureKinds: [] };
      return shape;
    };
    expect({ protocol: MEMBER_PROTOCOL, shape: finalShape() }).toEqual({ protocol: MEMBER_PROTOCOL, shape: workerShape(MEMBER_PROTOCOL) });
    expect({ protocol: SERVER_PROTOCOL, shape: finalShape() }).toEqual({ protocol: SERVER_PROTOCOL, shape: workerShape(SERVER_PROTOCOL) });
  });

  it('changes the kinds a member ships only with a member protocol bump, and ships only kinds the worker catalogues', () => {
    expect({ protocol: MEMBER_PROTOCOL, memberKinds: [...MEMBER_KINDS].sort() as readonly string[] }).toEqual({ protocol: MEMBER_PROTOCOL, memberKinds: FINAL_SHAPE_BY_PROTOCOL[MEMBER_PROTOCOL]?.memberKinds });
    expect(MEMBER_KINDS.filter((kind) => kindSpec(kind) === null)).toEqual([]);
  });

  it('sends nothing the worker would refuse for good: its channels are known, its sizes are under the caps, and a kind only newer servers know is sent to none that did not name it', () => {
    expect(OUTBOUND_CHANNELS.filter((channel) => !SERVER_CHANNELS.has(channel))).toEqual([]);
    expect(MEMBER_INLINE_TEXT_MAX_BYTES).toBeLessThan(MAX_PAYLOAD_BYTES);
    expect(TRANSCRIPT_SLICE_BYTES).toBeLessThanOrEqual(MAX_BLOB_BYTES);
    expect(KINDS.map((kind) => kind.name).sort()).toEqual([...MEMBER_KINDS, ...Object.values(FEATURE_KINDS)].sort());
  });

  it('sends every origin a capture rule can set as a prompt origin the worker admits', () => {
    const ruleOrigins = [...CaptureRuleSchema.shape.set_origin.unwrap().options, undefined];
    for (const origin of ruleOrigins) {
      expect({ origin, admitted: (SERVER_PROMPT_ORIGINS as readonly string[]).includes(wireOrigin(origin)) }).toEqual({ origin, admitted: true });
    }
  });

  it('the member code list is exactly the worker classifiers plus unavailable plus the retired codes an older server answers', () => {
    expect(REFUSAL_SUBJECT.project_header).toBe('deployment');
    expect(new Set(MEMBER_CODES)).toEqual(new Set([...CLASSIFIERS, UNAVAILABLE, ...RETIRED_SERVER_CODES]));
    expect(MEMBER_CODES).toHaveLength(CLASSIFIERS.length + 1 + RETIRED_SERVER_CODES.length);
    // A retired code is one this build's server never answers.
    for (const code of RETIRED_SERVER_CODES) expect(CLASSIFIERS as readonly string[]).not.toContain(code);
  });

  it('an invite link the member reads is one the worker mints: same path, same key shape', () => {
    expect(JOIN_PATH).toBe(SERVER_JOIN_PATH);
    expect(ENROLLMENT_KEY_PATTERN.source).toBe(SERVER_ENROLLMENT_KEY_PATTERN.source);
  });

  it('every producer identifier the member can emit satisfies the grammar the server holds it to', () => {
    // The value that broke a live run: a dev build's version carries semver
    // build metadata, and `+` is outside the class. The refusal is terminal,
    // so the event is dropped rather than retried.
    const shapes = [
      '0.0.0-dev+1.4.8-6-ge1c936ce-dirty',
      '1.4.8',
      `${'9'.repeat(90)}.0.0`,
      'has a space',
      'slash/and+plus',
      '',
      '…unicode…',
      getPluginVersion(),
    ];
    for (const shape of shapes) {
      const identifier = producerIdentifier(shape);
      expect({ shape, matches: PRODUCER_GRAMMAR.test(identifier) }).toEqual({ shape, matches: true });
    }
    // Legible, not just legal: the build is still identifiable afterwards.
    expect(producerIdentifier('0.0.0-dev+1.4.8-6-ge1c936ce-dirty')).toBe('0.0.0-dev-1.4.8-6-ge1c936ce-dirty');
    // Every symbiont the member can run under passes too — the grammar covers
    // the adapter name as well as the version.
    for (const agent of Object.keys(HOOK_CONFIG)) {
      expect({ agent, matches: PRODUCER_GRAMMAR.test(producerIdentifier(agent)) }).toEqual({ agent, matches: true });
    }
  });

  it('every member string bound equals the worker bound on the field it truncates for', () => {
    for (const [name, max] of Object.entries(BOUNDS) as Array<[keyof typeof BOUNDS, number]>) {
      const [kind, field, item] = BOUND_FIELDS[name];
      const spec = kindSpec(kind);
      expect({ name, spec: spec !== null }).toEqual({ name, spec: true });
      const bound = spec!.fields[field]?.bound;
      expect({ name, bound: bound?.type }).toEqual({ name, bound: item ? 'stringArray' : 'string' });
      const serverMax = bound!.type === 'stringArray' ? bound!.maxItem : bound!.type === 'string' ? bound!.max : -1;
      expect({ name, max }).toEqual({ name, max: serverMax });
    }
  });
});
