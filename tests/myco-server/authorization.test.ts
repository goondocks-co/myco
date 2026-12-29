import { describe, expect, it } from 'bun:test';
import { ACTIONS, RESOURCE_KINDS, authorize, authorizeDeclaration, memberSubject, type Action, type AuthorizationDeclaration, type AuthorizationResource, type AuthorizationSubject, type ResourceKind, type Transport } from '@myco-server-worker/auth/authorization.js';
import { ROUTES } from '@myco-server-worker/routes.js';
import { authorizeHttp, credentialListScope } from '@myco-server-worker/auth/http-authorization.js';
import { listCredentials } from '@myco-server-worker/read/credentials.js';
import { bootstrapOwnership } from '@myco-server-worker/db/identity/ownership.js';
import { issueMemberToken } from './helpers/member-token.js';
import { sqliteEnv } from './helpers/fixtures.js';

const DEPLOYMENT = 'deployment-a';
const MEMBER = 'member-a';
const SUBJECTS: Readonly<Record<string, AuthorizationSubject>> = {
  telemetry: { kind: 'telemetry', deploymentId: DEPLOYMENT, transport: 'http', live: true },
  owner: { kind: 'member', role: 'owner', memberId: MEMBER, deploymentId: DEPLOYMENT, transport: 'http', live: true },
  admin: { kind: 'member', role: 'admin', memberId: MEMBER, deploymentId: DEPLOYMENT, transport: 'http', live: true },
  member: { kind: 'member', role: 'member', memberId: MEMBER, deploymentId: DEPLOYMENT, transport: 'http', live: true },
  run: { kind: 'run', deploymentId: DEPLOYMENT, transport: 'http', live: true, projectId: 'project-a', runId: 'run-a', tokenId: 'credential-a', attempt: 2 },
  grant: { kind: 'grant', deploymentId: DEPLOYMENT, transport: 'http', live: true, projectId: 'project-a' },
  public: { kind: 'public', deploymentId: DEPLOYMENT, transport: 'http', live: true },
  account: { kind: 'account', deploymentId: DEPLOYMENT, transport: 'http', live: true },
  enrollment: { kind: 'enrollment', deploymentId: DEPLOYMENT, transport: 'http', live: true },
  runner: { kind: 'runner', deploymentId: DEPLOYMENT, transport: 'http', live: true, runnerId: 'runner-a', tokenId: 'runner-credential-a' },
  'runner-registration': { kind: 'runner-registration', deploymentId: DEPLOYMENT, transport: 'http', live: true },
  internal: { kind: 'internal', deploymentId: DEPLOYMENT, transport: 'http', live: true },
};

/** An owner's credential bound to one Project. */
const BOUND: AuthorizationSubject = { ...SUBJECTS.owner!, boundProjectId: 'project-a' };

const resource = (kind: ResourceKind): AuthorizationResource => ({
  kind, deploymentId: DEPLOYMENT, exists: true, projectId: 'project-a', ownerMemberId: MEMBER,
  claimantMemberId: MEMBER, requestedBy: MEMBER, uploader: true, bootstrapAllowed: true,
  runId: 'run-a', tokenId: 'credential-a', attempt: 2, id: 'runner-a',
});

// Each cell lists the approved actions; an omitted cell refuses every action.
const MEMBER_ACTIONS: Readonly<Partial<Record<ResourceKind, readonly Action[]>>> = {
  protocol: ['protocol'], settings: ['read'], directory: ['read'],
  credential: ['read', 'edit'], machine: ['read', 'edit', 'capture'],
  'machine-settings': ['claimant.read', 'claimant.edit', 'capture'],
  project: ['read'], processed: ['read', 'capture'], plan: ['read', 'edit', 'status', 'capture'],
  spore: ['read', 'edit'], raw: ['read', 'enumerate'], 'raw-index': ['enumerate'], run: ['read'],
};
const PRIVILEGED_HTTP: Readonly<Partial<Record<ResourceKind, readonly Action[]>>> = {
  settings: ['admin'], secret: ['admin'], credential: ['admin'], spore: ['admin'],
  project: ['admin'], processed: ['admin'], grant: ['admin'], enrollment: ['admin'], backup: ['admin'], run: ['admin'], member: ['admin', 'bootstrap', 'place'],
  runner: ['admin'],
};
/** A runner reaches the run queue and its own runner record over HTTP, and nothing else but the protocol. */
const RUNNER_HTTP: Readonly<Partial<Record<ResourceKind, readonly Action[]>>> = {
  protocol: ['protocol'], queue: ['claim', 'lease'], runner: ['read', 'edit'],
};
const OWNER_HTTP: Readonly<Partial<Record<ResourceKind, readonly Action[]>>> = {
  member: ['owner'], raw: ['owner'], enrollment: ['owner'],
};
const RUN_ACTIONS: Readonly<Partial<Record<ResourceKind, readonly Action[]>>> = {
  protocol: ['protocol'], project: ['read'], processed: ['read'], plan: ['read', 'edit'],
  spore: ['read', 'edit'], run: ['read', 'execute'],
};
const GRANT_ACTIONS: Readonly<Partial<Record<ResourceKind, readonly Action[]>>> = {
  protocol: ['protocol'], project: ['read'], processed: ['read'], plan: ['read'], spore: ['read', 'edit'],
};

function approvedActions(actor: string, transport: Transport, kind: ResourceKind): readonly Action[] {
  if (actor === 'telemetry') return transport === 'http' && kind === 'telemetry' ? ['append'] : [];
  if (actor === 'internal') return [];
  if (actor === 'run') return RUN_ACTIONS[kind] ?? [];
  if (actor === 'grant') return GRANT_ACTIONS[kind] ?? [];
  if (['public', 'account', 'enrollment', 'runner-registration'].includes(actor)) return kind === 'protocol' ? ['protocol'] : [];
  if (actor === 'runner') return transport === 'http' ? RUNNER_HTTP[kind] ?? [] : kind === 'protocol' ? ['protocol'] : [];
  // What a machine captures is decided by its person, not by a credential that works in one Project.
  const base = (MEMBER_ACTIONS[kind] ?? []).filter(action => actor !== 'bound' || action !== 'claimant.edit');
  const administrator = actor === 'owner' || actor === 'admin';
  // Through a tool an administrator reads the server's own state and erases a spore; every other administrator's change stays with the dashboard.
  const tooled = { settings: 'admin.read', member: 'admin.read', spore: 'erase' } as const;
  const shared = administrator && (kind === 'settings' || kind === 'member' || kind === 'spore') ? [...base, tooled[kind]] : base;
  if (transport === 'mcp') return shared;
  return [
    ...shared,
    ...(kind === 'project' && actor !== 'bound' ? ['create' as const] : []),
    ...(kind === 'session' && actor !== 'bound' ? ['delete' as const] : []),
    ...(kind === 'member' && actor !== 'bound' ? ['leave' as const] : []),
    ...(kind === 'raw' ? ['append' as const] : []),
    ...(kind === 'run' ? ['dispatch' as const, 'cancel' as const] : []),
    ...(kind === 'runner' ? ['read' as const] : []),
    ...(administrator ? PRIVILEGED_HTTP[kind] ?? [] : []),
    ...(actor === 'owner' ? OWNER_HTTP[kind] ?? [] : []),
  ];
}

describe('Deployment authorization policy', () => {
  it('resolves device approval to the actor and their current role despite requested identities', async () => {
    const e = sqliteEnv();
    try {
      e.sqlite.run("UPDATE deployment_ownership SET member_id = 'mem_machine_1', revision = 1 WHERE id = 1");
      e.sqlite.run("UPDATE members SET role = 'member' WHERE id = 'mem_machine_2'");
      const declaration = ROUTES.find(route => route.path === '/api/device/approve')!.authorization;
      for (const [memberId, role] of [['mem_machine_1', 'owner'], ['mem_machine_3', 'admin'], ['mem_machine_2', 'member']] as const) {
        const subject = await memberSubject(e.db, memberId, 'http');
        const decision = await authorizeHttp(e.serverEnv, declaration, { kind: 'member', memberId }, { body: { memberId: 'someone-else', role: 'owner' } }, 100);
        if (decision.kind !== 'authorized') throw new Error(decision.code);
        const resolved = decision.resource;
        expect(resolved).toMatchObject({ ownerMemberId: memberId, grantedRole: role });
        expect(authorizeDeclaration(subject, declaration, {}, resolved)).toBe(true);
        e.sqlite.query('UPDATE members SET revoked_at = ? WHERE id = ?').run(100, memberId);
        expect((await authorizeHttp(e.serverEnv, declaration, { kind: 'member', memberId }, {}, 100)).kind).toBe('refused');
      }
    } finally { e.sqlite.close(); }
  });

  it('self enrollment cannot target another member or exceed the live role', () => {
    for (const actor of ['owner', 'admin', 'member']) {
      expect(authorize(SUBJECTS[actor]!, 'enroll.self', { ...resource('enrollment'), ownerMemberId: 'someone-else', grantedRole: 'member' })).toBe(false);
    }
    expect(authorize(SUBJECTS.admin!, 'enroll.self', { ...resource('enrollment'), grantedRole: 'owner' })).toBe(false);
    expect(authorize(SUBJECTS.member!, 'enroll.self', { ...resource('enrollment'), grantedRole: 'admin' })).toBe(false);
  });

  it('gives a Project-bound credential another member\'s run, credential or machine never, and its own always', () => {
    for (const [kind, action] of [['run', 'cancel'], ['credential', 'read'], ['credential', 'edit'], ['machine', 'read'], ['machine', 'edit']] as const) {
      const theirs = { ...resource(kind), ownerMemberId: 'member-b', claimantMemberId: 'member-b', requestedBy: 'member-b' };
      const ask = (subject: AuthorizationSubject) => [authorize(subject, action, theirs), authorize(subject, action, resource(kind))];
      expect({ kind, action, bound: ask(BOUND), admin: ask(SUBJECTS.admin!) }).toEqual({ kind, action, bound: [false, true], admin: [true, true] });
    }
  });

  it('refuses every cross-Deployment and missing identity even when the role or run evidence otherwise admits it', () => {
    for (const [actor, initial] of Object.entries(SUBJECTS)) {
      for (const kind of RESOURCE_KINDS) {
        for (const action of approvedActions(actor, 'http', kind)) {
          expect(authorize(initial, action, { ...resource(kind), deploymentId: 'deployment-b' })).toBe(false);
          expect(authorize({ ...initial, deploymentId: '' }, action, resource(kind))).toBe(false);
          expect(authorize(initial, action, { ...resource(kind), exists: false })).toBe(false);
          expect(authorize({ ...initial, live: false }, action, resource(kind))).toBe(false);
        }
      }
    }
  });

  it('keeps processed Projects shared while run and grant Projects remain bound', () => {
    for (const actor of ['owner', 'admin', 'member']) {
      expect(authorize({ ...SUBJECTS[actor], projectId: 'project-b' }, 'read', resource('processed'))).toBe(true);
    }
    for (const actor of ['run', 'grant']) {
      expect(authorize(SUBJECTS[actor], 'read', { ...resource('processed'), projectId: 'project-b' })).toBe(false);
      expect(authorize({ ...SUBJECTS[actor], projectId: undefined }, 'read', resource('processed'))).toBe(false);
    }
  });

  it('denies raw bytes to owner and admin unless immutable uploader evidence admits them', () => {
    for (const actor of ['owner', 'admin', 'member', 'run', 'grant']) {
      for (const transport of ['http', 'mcp'] as const) {
        const subject = { ...SUBJECTS[actor], transport };
        expect(authorize(subject, 'read', { ...resource('raw'), uploader: false })).toBe(false);
        expect(authorize(subject, 'enumerate', { ...resource('raw'), uploader: false })).toBe(false);
        expect(authorize(subject, 'read', { ...resource('raw'), uploader: undefined })).toBe(false);
        expect(authorize(subject, 'read', resource('raw'))).toBe(['owner', 'admin', 'member'].includes(actor));
      }
    }
  });

  it('requires the claimant for machine settings, roots, connect and capture even for owner/admin', () => {
    for (const actor of ['owner', 'admin', 'member']) {
      for (const action of ['claimant.read', 'claimant.edit', 'capture'] as const) {
        expect(authorize(SUBJECTS[actor], action, { ...resource('machine-settings'), claimantMemberId: 'member-b' })).toBe(false);
        expect(authorize(SUBJECTS[actor], action, { ...resource('machine-settings'), claimantMemberId: undefined })).toBe(false);
        expect(authorize(SUBJECTS[actor], action, resource('machine-settings'))).toBe(true);
      }
    }
  });

  it('members cancel only their requested run and ordinary roles cannot execute run controls', () => {
    for (const actor of ['owner', 'admin', 'member']) {
      expect(authorize(SUBJECTS[actor], 'cancel', { ...resource('run'), requestedBy: 'member-b' })).toBe(actor !== 'member');
      expect(authorize(SUBJECTS[actor], 'execute', resource('run'))).toBe(false);
    }
    expect(authorize(SUBJECTS.member, 'cancel', { ...resource('run'), requestedBy: undefined })).toBe(false);
  });

  it('members delete only the session that is theirs, from the dashboard and through no credential or tool', () => {
    const [mine, theirs] = [SUBJECTS.member.memberId, 'member-b'].map(ownerMemberId => ({ ...resource('session'), ownerMemberId }));
    expect([mine, theirs].map(session => authorize(SUBJECTS.member, 'delete', session!))).toEqual([true, false]);
    for (const subject of [{ ...SUBJECTS.member, tokenId: 'credential-a' }, { ...SUBJECTS.admin, tokenId: 'credential-a' }, { ...SUBJECTS.member, transport: 'mcp' as const }, BOUND])
      expect(authorize(subject, 'delete', mine!)).toBe(false);
  });

  it('only the person themselves leaves a Project, from the dashboard and through no credential or tool', () => {
    const [mine, theirs] = [MEMBER, 'member-b'].map(ownerMemberId => ({ ...resource('member'), ownerMemberId }));
    expect([SUBJECTS.member, SUBJECTS.owner].map(subject => [mine, theirs].map(person => authorize(subject!, 'leave', person!)))).toEqual([[true, false], [true, false]]);
    for (const subject of [{ ...SUBJECTS.member, tokenId: 'credential-a' }, { ...SUBJECTS.admin, tokenId: 'credential-a' }, { ...SUBJECTS.member, transport: 'mcp' as const }, BOUND, { ...BOUND, tokenId: 'credential-a' }])
      expect(authorize(subject, 'leave', mine!)).toBe(false);
  });

  it('run admission requires its credential, run, Project and authoritative attempt together', () => {
    const subject = SUBJECTS.run;
    for (const kind of ['run', 'processed', 'spore'] as const) {
      const action = kind === 'run' ? 'execute' : kind === 'spore' ? 'edit' : 'read';
      expect(authorize(subject, action, resource(kind))).toBe(true);
      for (const mismatch of [
        { projectId: 'project-b' }, { runId: 'run-b' }, { tokenId: 'credential-b' }, { attempt: 3 },
        { projectId: undefined }, { runId: undefined }, { tokenId: undefined }, { attempt: undefined },
      ]) {
        expect({ kind, mismatch, admitted: authorize(subject, action, { ...resource(kind), ...mismatch }) })
          .toEqual({ kind, mismatch, admitted: false });
      }
    }
  });

  it('admin authority does not revoke owner control credentials or alter the owner member', () => {
    for (const kind of ['member', 'credential'] as const) {
      expect(authorize(SUBJECTS.admin, 'admin', { ...resource(kind), protectedOwner: true })).toBe(false);
      expect(authorize(SUBJECTS.owner, 'admin', { ...resource(kind), protectedOwner: true })).toBe(true);
    }
    for (const role of ['owner', 'admin', 'member']) {
      expect(authorize(SUBJECTS[role], 'owner', resource('member'))).toBe(role === 'owner');
    }
  });

  it('resolves owner member and credential protections from the serving store rather than a requested identity', async () => {
    const e = sqliteEnv();
    try {
      e.sqlite.run("UPDATE members SET role = 'admin' WHERE id IN ('mem_machine_1', 'mem_machine_2')");
      await bootstrapOwnership(e.db, 'mem_machine_1', 'mem_machine_1', '0', 100);
      const credential = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, 100);
      const admin = await memberSubject(e.db, 'mem_machine_2', 'http');
      const owner = await memberSubject(e.db, 'mem_machine_1', 'http');
      expect(admin.role).toBe('admin');
      expect(owner.role).toBe('owner');
      const memberDeclaration: AuthorizationDeclaration = { source: { kind: 'server' }, subjects: ['member'], transport: 'http', resource: 'member', resolver: 'member', action: 'admin' };
      const credentialDeclaration: AuthorizationDeclaration = { source: { kind: 'self' }, subjects: ['member'], transport: 'http', resource: 'credential', resolver: 'credential', action: 'edit' };
      const memberInput = { params: { memberId: 'mem_machine_1' } };
      const credentialInput = { params: { id: credential.tokenId } };
      expect(await authorizeHttp(e.serverEnv, memberDeclaration, { kind: 'member', memberId: owner.memberId! }, memberInput, 100)).toMatchObject({ kind: 'authorized', resource: { exists: true, protectedOwner: true } });
      expect(await authorizeHttp(e.serverEnv, credentialDeclaration, { kind: 'member', memberId: owner.memberId! }, credentialInput, 100)).toMatchObject({ kind: 'authorized', resource: { exists: true, protectedOwner: true, ownerMemberId: 'mem_machine_1' } });
      expect((await authorizeHttp(e.serverEnv, memberDeclaration, { kind: 'member', memberId: admin.memberId! }, memberInput, 100)).kind === 'authorized').toBe(false);
      expect((await authorizeHttp(e.serverEnv, credentialDeclaration, { kind: 'member', memberId: admin.memberId! }, credentialInput, 100)).kind === 'authorized').toBe(false);
      expect((await authorizeHttp(e.serverEnv, { ...credentialDeclaration, action: 'read' }, { kind: 'member', memberId: admin.memberId! }, credentialInput, 100)).kind === 'authorized').toBe(false);
      expect((await authorizeHttp(e.serverEnv, memberDeclaration, { kind: 'member', memberId: owner.memberId! }, memberInput, 100)).kind === 'authorized').toBe(true);
      expect((await authorizeHttp(e.serverEnv, credentialDeclaration, { kind: 'member', memberId: owner.memberId! }, credentialInput, 100)).kind === 'authorized').toBe(true);
      const sibling = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, 100);
      expect((await listCredentials(e.db, 100, credentialListScope(admin))).rows.map(row => row.id)).toEqual([sibling.tokenId]);
      expect((await listCredentials(e.db, 100, credentialListScope(owner))).rows.map(row => row.id).sort()).toEqual([credential.tokenId, sibling.tokenId].sort());
      expect(() => credentialListScope({ ...admin, live: false })).toThrow('Credential collection access refused');
      expect((await authorizeHttp(e.serverEnv, memberDeclaration, { kind: 'member', memberId: owner.memberId! }, { params: { memberId: 'missing' } }, 100)).kind === 'authorized').toBe(false);
      expect((await authorizeHttp(e.serverEnv, credentialDeclaration, { kind: 'member', memberId: owner.memberId! }, { params: { id: 'missing' } }, 100)).kind === 'authorized').toBe(false);
    } finally { e.sqlite.close(); }
  });

  it('refuses unknown actions, resources, subjects and undeclared or incompatible declarations', () => {
    const valid: AuthorizationDeclaration = { source: { kind: 'path' }, subjects: ['member'], transport: 'http', resource: 'processed', resolver: 'project', action: 'read' };
    expect(authorizeDeclaration(SUBJECTS.member, valid, {}, resource('processed'))).toBe(true);
    expect(authorizeDeclaration(SUBJECTS.member, undefined, {}, resource('processed'))).toBe(false);
    expect(authorizeDeclaration(SUBJECTS.member, { ...valid, transport: 'mcp' }, {}, resource('processed'))).toBe(false);
    expect(authorizeDeclaration(SUBJECTS.member, { ...valid, subjects: ['run'] }, {}, resource('processed'))).toBe(false);
    expect(authorizeDeclaration(SUBJECTS.member, valid, {}, resource('secret'))).toBe(false);
    expect(authorizeDeclaration(SUBJECTS.member, { ...valid, resolver: 'unknown' as AuthorizationDeclaration['resolver'] }, {}, resource('processed'))).toBe(false);
    for (const action of ACTIONS) {
      expect(authorize(SUBJECTS.member, action, resource('backup'))).toBe(false);
    }
    expect(authorize(SUBJECTS.owner, 'execute', resource('secret'))).toBe(false);
    expect(authorize(SUBJECTS.owner, 'unknown' as Action, resource('processed'))).toBe(false);
    expect(authorize(SUBJECTS.owner, 'read', { ...resource('processed'), kind: 'unknown' as ResourceKind })).toBe(false);
    expect(authorize({ ...SUBJECTS.owner, kind: 'unknown' as AuthorizationSubject['kind'] }, 'read', resource('processed'))).toBe(false);
  });
});
