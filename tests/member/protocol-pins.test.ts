import { createServer } from '@myco-server-worker/pipeline.js';
import { ROUTES } from '@myco-server-worker/routes.js';
import { sqliteEnv } from '../myco-server/helpers/fixtures.js';
import { AUTH_SETUP_CODES, type JoinedMemberIdentity } from '@goondocks/myco-shared/member-protocol';
/**
 * Cross-package pins between the member and the worker. The two live under
 * separate npm roots and share no module, so every value both sides must agree
 * on is asserted here against the worker's own exports.
 */
import { describe, expect, it } from 'bun:test';
import { LINEAGE_REPLAY_GRACE_MS, MAX_BLOB_BYTES, MIN_COMPAT_MEMBER_PROTOCOL, PROTOCOL_HEADER as SERVER_PROTOCOL_HEADER, SERVER_PROTOCOL } from '@myco-server-worker/constants.js';
import { CLASSIFIERS, UNAVAILABLE } from '@myco-server-worker/telemetry.js';
import { isProjectId as serverIsProjectId, PROJECT_ID as SERVER_PROJECT_ID } from '@myco-server-worker/pipeline.js';
import { JOIN_PATH as SERVER_JOIN_PATH } from '@myco-server-worker/constants.js';
import { ENROLLMENT_KEY_PATTERN as SERVER_ENROLLMENT_KEY_PATTERN } from '@myco-server-worker/auth/enrollment.js';
import { CHANNELS as SERVER_CHANNELS, ID_GRAMMAR, MAX_PAYLOAD_BYTES, PRODUCER_GRAMMAR } from '@myco-server-worker/ingest/envelope.js';
import { IMPORT_PLAN_MAX_CANDIDATES as SERVER_PLAN_MAX } from '@myco-server-worker/constants.js';
import { IMPORT_PLAN_MAX_CANDIDATES as MEMBER_PLAN_MAX } from '@myco/member/import.js';
import { OUTBOUND_CHANNELS as MEMBER_CHANNELS } from '@myco/member/envelope.js';
import { KINDS, kindSpec, PLAN_SOURCES as SERVER_PLAN_SOURCES, PLAN_STATUSES as SERVER_PLAN_STATUSES, PROMPT_ORIGINS as SERVER_PROMPT_ORIGINS, TRANSCRIPT_ROLES as SERVER_TRANSCRIPT_ROLES } from '@myco-server-worker/ingest/kinds.js';
import { FEATURE_KINDS, LAUNCH_PARENT_FEATURE, MYCO_TOOL_RESULT_FEATURE, PROJECT_NAME_FEATURE, TOOL_RESULT_REASON_FEATURE, featuresNamed, MEMBER_KINDS, PLAN_SOURCES, PLAN_STATUSES, PROMPT_ORIGINS, TRANSCRIPT_ROLES } from '@goondocks/myco-shared/member-protocol';
import { CaptureRuleSchema } from '@goondocks/myco-shared/capture-rule-schema';
import { MEMBER_TOKEN_PATTERN as SERVER_TOKEN_PATTERN } from '@myco-server-worker/auth/tokens.js';
import { longestDeclaredHookTimeoutMs } from '@myco/member/budget.js';
import { isProjectId as memberIsProjectId, PROJECT_ID_PATTERN as MEMBER_PROJECT_ID_PATTERN } from '@myco/member/constants.js';
import {
  ENROLLMENT_KEY_PATTERN, JOIN_PATH,
  MEMBER_CODES, MEMBER_ID_NAMESPACE, MEMBER_INLINE_TEXT_MAX_BYTES, MEMBER_PROTOCOL, MEMBER_TOKEN_PATTERN, PARKED_CODE, PROTOCOL_HEADER, RESLICE_CODES, RETIRED_SERVER_CODES, TRANSCRIPT_SLICE_BYTES,
} from '@myco/member/constants.js';
import { BOUNDS, producerIdentifier, wireOrigin } from '@myco/member/envelope.js';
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
  mycoTool: ['tool.use', 'mycoTool'],
  mycoOp: ['tool.use', 'mycoOp'],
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
 * refused `invalid_field` and dropped, never held. A member that widens one of
 * these, or a worker that adds a required field, would have its records
 * dropped by the other side at the same protocol, so the change is a member
 * protocol bump and a new row here, never an edit of an existing row.
 *
 * A protocol row also admits ADVERTISED kinds and optional fields. A field
 * shipped only to an advertising Deployment has its feature, kind, optional
 * status and enum values pinned separately in `featureFields`; the base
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
        'session.start': { launchParentSessionId: { required: false, enums: null } },
      },
      'myco-tool-result': {
        'tool.use': { mycoResult: { required: false, bound: { type: 'mycoResult', maxBytes: 8192 } } },
      },
      'tool-result-reason': {
        'tool.failure': { resultReason: { required: false, enums: ['no_result', 'pending_limit', 'reported'] } },
        'tool.use': { resultReason: { required: false, enums: ['no_result', 'pending_limit', 'reported'] } },
      },
    },
    channels: ['cli', 'http', 'import'],
    kinds: {
      'attachment': { required: ['attachmentId', 'blob'], enums: {} },
      'compaction.post': { required: [], enums: {}, atMostOne: ['summary', 'blob'] },
      'context.delivered': { sourceKeys: ['renderedToolCallKey'], required: [], enums: {
        renderedScheme: ['claude-v1', 'codex-turn-v1', 'hook-mint-v1', 'legacy-v1', 'member-transcript-v1', 'offset-v1', 'stamp-or-offset-v1'],
        renderedScopeReason: ['absent_key', 'scheme', 'steering', 'transcript_only'], sessionRecord: ['plan-nudge'] },
        pairs: [{ fields: ['receiptId', 'answerId', 'sessionRecord'], rule: 'at-least-one' }, { fields: ['renderedIn', 'renderedScopeReason'], rule: 'exactly-one' }] },
      'compaction.pre': { required: [], enums: {}, atMostOne: ['summary', 'blob'] },
      'error': { required: ['message'], enums: {} },
      'notification': { required: ['message'], enums: {} },
      'plan': { required: ['planKey'], enums: { source: ['path', 'save', 'tag'], status: ['abandoned', 'active', 'completed', 'in_progress'] }, exactlyOne: ['content', 'blob'] },
      'prompt': { required: ['origin', 'promptId'], enums: { origin: ['agent_dispatch', 'hook_injected', 'system', 'unknown', 'user'] }, exactlyOne: ['text', 'blob'] },
      'response': { required: ['responseId'], enums: {}, exactlyOne: ['text', 'blob'] },
      'session.end': { required: [], enums: {} },
      'session.start': { required: ['agent'], enums: {} },
      'stop.failure': { required: [], enums: {} },
      'subagent.start': { required: ['subagentId'], enums: {} },
      'subagent.stop': { required: ['subagentId'], enums: {} },
      'task.completed': { required: [], enums: {} },
      'tool.failure': { required: ['errorMessage', 'success', 'toolCallId', 'toolName'], enums: {}, exactlyOne: ['input', 'blob'], atMostOne: ['output', 'outputBlob'] },
      'tool.use': { required: ['success', 'toolCallId', 'toolName'], enums: {}, exactlyOne: ['input', 'blob'], atMostOne: ['output', 'outputBlob'] },
      'transcript.segment': { required: ['baseOffset', 'blob', 'length', 'transcriptId'], enums: { role: ['primary', 'subagent'] } },
      'turn': { required: ['phase'], enums: { phase: ['end', 'start'] } },
    },
  },
};

/** The worker's final-shape judgements, read from its own catalogue. */
function finalShape(): unknown {
  const kinds = Object.fromEntries([...KINDS].sort((a, b) => a.name.localeCompare(b.name)).map((spec) => {
    const required = Object.entries(spec.fields).filter(([, f]) => f.required === true).map(([field]) => field).sort();
    const enums = Object.fromEntries(Object.entries(spec.fields)
      .filter(([field]) => !(field === 'resultReason' && (spec.name === 'tool.failure' || spec.name === 'tool.use')))
      .flatMap(([field, f]) => (f.bound.type === 'enum' ? [[field, [...f.bound.values].sort()] as const] : []))
      .sort(([a], [b]) => a.localeCompare(b)));
    const sourceKeys = Object.entries(spec.fields).filter(([, field]) => field.bound.type === 'sourceKey').map(([name]) => name).sort();
    return [spec.name, { ...(sourceKeys.length ? { sourceKeys } : {}), required, enums, ...(spec.exactlyOne ? { exactlyOne: [...spec.exactlyOne] } : {}), ...(spec.atMostOne ? { atMostOne: [...spec.atMostOne] } : {}), ...(spec.pairs ? { pairs: spec.pairs.map((p) => ({ fields: [...p.fields], rule: p.rule })) } : {}) }];
  }));
  const launchParent = kindSpec('session.start')?.fields.launchParentSessionId;
  const mycoResult = kindSpec('tool.use')?.fields.mycoResult;
  const featureFields = {
    [MYCO_TOOL_RESULT_FEATURE]: {
      'tool.use': { mycoResult: mycoResult === undefined ? null : { required: mycoResult.required === true, bound: mycoResult.bound } },
    },
    [LAUNCH_PARENT_FEATURE]: {
      'session.start': { launchParentSessionId: launchParent === undefined ? null : { required: launchParent.required === true, enums: launchParent.bound.type === 'enum' ? [...launchParent.bound.values].sort() : null } },
    },
    [TOOL_RESULT_REASON_FEATURE]: Object.fromEntries(['tool.failure', 'tool.use'].map(kind => {
      const field = kindSpec(kind)?.fields.resultReason;
      return [kind, { resultReason: field === undefined ? null : {
        required: field.required === true,
        enums: field.bound.type === 'enum' ? [...field.bound.values].sort() : null,
      } }];
    })),
  };
  return { channels: [...SERVER_CHANNELS].sort(), kinds, featureFields };
}

describe('member ↔ worker pins', () => {
  it('serves self-revocation as a member credential route with explicit edit authority', () => {
    const route = ROUTES.find((candidate) => candidate.method === 'POST' && candidate.path === '/members/credential/revoke');
    expect(route).toMatchObject({ auth: 'member', bodyMode: 'json', scope: 'credential', capture: false,
      shape: 'persisted', authorization: { resource: 'credential', action: 'edit', resolver: 'credential', subjects: ['member'], transport: 'http' } });
    expect(route).toHaveProperty('admitsLapsed', true);
  });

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

  it('catalogues every advertised kind, ships none of them unasked, and changes the advertised set only in the protocol\'s own row', () => {
    expect(featuresNamed(PROJECT_NAME_FEATURE)).toEqual(['project-name']);
    expect(featuresNamed(TOOL_RESULT_REASON_FEATURE)).toEqual(['tool-result-reason']);
    expect(featuresNamed(LAUNCH_PARENT_FEATURE)).toEqual(['launch-parent']);
    expect(featuresNamed(MYCO_TOOL_RESULT_FEATURE)).toEqual(['myco-tool-result']);
    const advertised: readonly string[] = Object.values(FEATURE_KINDS).sort();
    expect({ protocol: MEMBER_PROTOCOL, featureKinds: advertised }).toEqual({ protocol: MEMBER_PROTOCOL, featureKinds: FINAL_SHAPE_BY_PROTOCOL[MEMBER_PROTOCOL]?.featureKinds });
    expect(advertised.filter((kind) => kindSpec(kind) === null)).toEqual([]);
    expect(advertised.filter((kind) => (MEMBER_KINDS as readonly string[]).includes(kind))).toEqual([]);
    // The worker catalogues exactly what a member ships unasked and what it ships when asked.
    expect(KINDS.map((k) => k.name).sort()).toEqual([...MEMBER_KINDS, ...advertised].sort());
  });

  it('judges a record\'s enum fields against the lists the member\'s emitted values are typed from', () => {
    // The member's prompt origin, plan status and transcript role are typed
    // from these lists, so the worker admitting a list of its own would let the
    // two drift apart with no protocol row changing.
    expect(SERVER_PROMPT_ORIGINS).toBe(PROMPT_ORIGINS);
    expect(SERVER_PLAN_STATUSES).toBe(PLAN_STATUSES);
    expect(SERVER_PLAN_SOURCES).toBe(PLAN_SOURCES);
    expect(SERVER_TRANSCRIPT_ROLES).toBe(TRANSCRIPT_ROLES);
  });

  it('sends every origin a capture rule can set as a prompt origin the worker admits', () => {
    const ruleOrigins = [...CaptureRuleSchema.shape.set_origin.unwrap().options, undefined];
    for (const origin of ruleOrigins) {
      expect({ origin, admitted: (SERVER_PROMPT_ORIGINS as readonly string[]).includes(wireOrigin(origin)) }).toEqual({ origin, admitted: true });
    }
  });

  it('the member code list is exactly the worker classifiers plus unavailable plus the retired codes an older server answers', () => {
    expect(new Set(MEMBER_CODES)).toEqual(new Set([...CLASSIFIERS, UNAVAILABLE, ...RETIRED_SERVER_CODES]));
    expect(MEMBER_CODES).toHaveLength(CLASSIFIERS.length + 1 + RETIRED_SERVER_CODES.length);
    // A retired code is one this build's server never answers.
    for (const code of RETIRED_SERVER_CODES) expect(CLASSIFIERS as readonly string[]).not.toContain(code);
  });

  it('agrees on the channels an envelope may carry, and on the candidates one import plan holds', () => {
    // Every channel the member can build is one the worker admits. A subset,
    // not an equality: `http` is a channel the worker takes from a caller the
    // member is not. A member channel the worker does not know is a refusal the
    // member cannot see coming.
    expect(MEMBER_CHANNELS.filter((c) => !SERVER_CHANNELS.has(c))).toEqual([]);
    expect(MEMBER_CHANNELS).toContain('import');
    // The member trims to this before it asks; the route refuses above it. A
    // member trimming to more than the route takes is a refused request rather
    // than a smaller import.
    expect(MEMBER_PLAN_MAX).toBe(SERVER_PLAN_MAX);
    expect(CLASSIFIERS as readonly string[]).not.toContain(UNAVAILABLE);
  });

  it('an invite link the member reads is one the worker mints: same path, same key shape', () => {
    expect(JOIN_PATH).toBe(SERVER_JOIN_PATH);
    expect(ENROLLMENT_KEY_PATTERN.source).toBe(SERVER_ENROLLMENT_KEY_PATTERN.source);
  });

  it('the action classes name worker classifiers', () => {
    for (const code of RESLICE_CODES) expect(CLASSIFIERS as readonly string[]).toContain(code);
    // Parking answers an older server's quota refusal; this build's server never parks a member.
    expect(RETIRED_SERVER_CODES as readonly string[]).toContain(PARKED_CODE);
  });

  it('inline and slice ceilings sit under the server caps', () => {
    expect(MEMBER_INLINE_TEXT_MAX_BYTES).toBeLessThan(MAX_PAYLOAD_BYTES);
    expect(TRANSCRIPT_SLICE_BYTES).toBeLessThanOrEqual(MAX_BLOB_BYTES);
  });

  it('the derivation namespace is itself in the id grammar', () => {
    expect(ID_GRAMMAR.test(MEMBER_ID_NAMESPACE)).toBe(true);
  });

  it('the token shape the member checks is the shape the server mints', () => {
    expect(MEMBER_TOKEN_PATTERN.source).toBe(SERVER_TOKEN_PATTERN.source);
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

  it('admits exactly the project ids the server does — no more, since the member decides one before the server ever sees it', () => {
    // `myco member join` records a Project id and its only server contact is a body-less
    // health check, so the server never sees the id until the first capture. A member
    // that admits a superset therefore reports a successful join and is then refused
    // every request, which the spool reads as terminal: events dropped, rotation dead.
    expect(MEMBER_PROJECT_ID_PATTERN.source).toBe(SERVER_PROJECT_ID.source);
    for (const id of ['proj_1', 'a', 'a.b-c_d', 'x'.repeat(64)]) {
      expect({ id, member: memberIsProjectId(id), server: serverIsProjectId(id) }).toEqual({ id, member: true, server: true });
    }
    for (const id of ['', '.', '..', 'x'.repeat(65), 'has space', 'my:proj', 'a/b', 'a\\b']) {
      expect({ id, member: memberIsProjectId(id), server: serverIsProjectId(id) }).toEqual({ id, member: false, server: false });
    }
  });

  it("the server's replay grace outlasts the longest hook any symbiont declares, so a rotation race is never recorded as unexplained", () => {
    // Two hooks on one machine can both be in flight when one rotates; the loser reaches
    // the server on a credential the winner's first use has just revoked. The harness
    // kills a hook at its declared timeout, so that is the longest such a request can
    // lag. A grace at or below it starts marking ordinary races `withinHookRace: false`,
    // which is the signal an operator would act on.
    const longest = longestDeclaredHookTimeoutMs();
    expect(longest).toBeGreaterThan(0);
    expect({ grace: LINEAGE_REPLAY_GRACE_MS, longest, outlasts: LINEAGE_REPLAY_GRACE_MS > longest })
      .toEqual({ grace: LINEAGE_REPLAY_GRACE_MS, longest, outlasts: true });
  });

  it('accepts a repository name as an additive optional session-start field', () => {
    expect(kindSpec('session.start')!.fields.projectName).toEqual({ bound: { type: 'string', max: BOUNDS.projectName }, required: false, column: undefined });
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

describe('additive auth setup protocol', () => {
  it('keeps unconfigured sign-in absent to old probes: 401 with an additive code on both routes', async () => {
    const e = sqliteEnv();
    try {
      const server = createServer({ now: Date.now, sourceOf: () => '192.0.2.44', fetchImpl: () => { throw new Error('no OAuth'); } });
      for (const path of ['/auth/me', '/auth/login']) {
        const response = await server.handleRequest(new Request('https://s' + path), e.serverEnv);
        const body = await response.json() as Record<string, unknown>;
        expect({ status: response.status, error: body.error }).toEqual({ status: 401, error: 'sign_in_unconfigured' });
      }
    } finally { e.sqlite.close(); }
  });

  it('pins refusal names and keeps identity fields optional for older Deployments', () => {
    expect(AUTH_SETUP_CODES).toEqual({ noOwner: 'no_owner', unclaimed: 'unclaimed', ownerLinkDenied: 'owner_link_denied', signInUnconfigured: 'sign_in_unconfigured' });
    const older: JoinedMemberIdentity = {};
    const current: JoinedMemberIdentity = { memberLabel: 'octocat', owner: true };
    expect(older).toEqual({});
    expect(current).toEqual({ memberLabel: 'octocat', owner: true });
    expect(MEMBER_PROTOCOL).toBe(1);
  });
});
