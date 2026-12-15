import { authorityPaths, throughBarrel } from './boundaries/handler-authority.js';
import { isOperationHandler, operationHandler } from '@myco-server-worker/auth/operation-handler.js';
import { httpPolicy } from '@myco-server-worker/auth/http-authorization.js';
import type { Authorized, ReadScope, ProjectSet } from '@myco-server-worker/auth/authorization.js';
import type { OperationHandler } from '@myco-server-worker/context.js';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-v6';
import { ACTIONS, validOperation, supportsAction, RESOURCE_KINDS, RESOURCE_RESOLVERS, SUBJECT_KINDS, type AuthorizationDeclaration } from '@myco-server-worker/auth/authorization.js';
import { ROUTES, RETIRED_ROUTES, type CheckedRoute, type Route } from '@myco-server-worker/routes.js';
import { NO_OP, TOOL_REGISTRY, toolPolicy, type RegistryEntry } from '@myco-server-worker/mcp/registry.js';
import { RUN_TOOL_REGISTRY } from '@myco-server-worker/mcp/run-surface.js';
import { TOOL_DEFINITIONS, type ToolDefinition } from '@myco-server-worker/mcp/definitions.js';
import { RUN_DEFINITIONS } from '@myco-server-worker/mcp/run-definitions.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../packages/myco-server/src');
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');
const DECLARING_MODULES = new Set(['routes.ts', 'mcp/registry.ts', 'mcp/run-surface.ts']);
const RAW_READ_CAPABILITIES = new Set([
  'core/raw-resources.ts', 'ingest/parse.ts', 'core/stored-object.ts',
  'read/processed.ts', 'core/embedding/reconcile.ts', 'core/search-index.ts',
  'core/registered-content.ts', 'core/content-budget.ts', 'core/relational-snapshot.ts', 'content/document-reader.ts',
]);

const UNMOVED = [
  "GET /api/projects/{projectId}/canopy-map", "GET /api/projects/{projectId}/search", "GET /api/projects/{projectId}/activity", "GET /api/projects/{projectId}/sessions",
  "GET /api/projects/{projectId}/sessions/{sessionId}", "GET /api/projects/{projectId}/sessions/{sessionId}/{child}", "GET /api/projects/{projectId}/sessions/{sessionId}/commits",
  "GET /api/projects/{projectId}/sessions/{sessionId}/artifacts", "GET /api/projects/{projectId}/sessions/{sessionId}/family",
  "GET /api/projects/{projectId}/sessions/{sessionId}/invocations", "GET /api/projects/{projectId}/sessions/{sessionId}/files",
  "GET /api/projects/{projectId}/sessions/{sessionId}/turns", "GET /api/projects/{projectId}/sessions/{sessionId}/turns/{promptId}",
  "GET /api/projects/{projectId}/sessions/{sessionId}/turns/{promptId}/tool-calls", "GET /api/projects/{projectId}/plans", "GET /api/projects/{projectId}/plans/{planKey}",
  "GET /api/projects/{projectId}/spores", "GET /api/projects/{projectId}/spores/{sporeId}", "GET /api/projects/{projectId}/release-states",
  "GET /api/projects/{projectId}/sessions/{sessionId}/transcript", "GET /api/projects/{projectId}/processed/{kind}/{id}", "GET /api/projects/{projectId}/blobs/{key}",
  "POST /api/projects/{projectId}/runs/{runId}/cancel", "POST /api/harness/dispatch", "GET /api/projects/{projectId}/runs", "GET /api/projects/{projectId}/runs/{runId}",
  "GET /api/projects/{projectId}/runs/{runId}/calls", "GET /api/projects/{projectId}/runs/{runId}/steps",
  "POST /api/projects/{projectId}/archive", "POST /api/projects/{projectId}/unarchive", "PATCH /api/projects/{projectId}",
  "POST /api/projects/{projectId}/sessions/{sessionId}/plans/{planKey}/status", "POST /api/projects/{projectId}/sessions/{sessionId}/title",
  "POST /api/projects/{projectId}/sessions/{sessionId}/tombstone", "GET /api/projects/{projectId}/sessions/{sessionId}/deletion",
  "POST /api/projects/{projectId}/sessions/{sessionId}/end", "GET /api/projects/{projectId}/grants", "POST /api/projects/{projectId}/grants",
  "POST /api/projects/{projectId}/grants/{grantId}/rotate", "POST /api/projects/{projectId}/grants/{grantId}/revoke", "GET /api/projects/{projectId}/spores/{sporeId}/curation",
  "POST /api/projects/{projectId}/curation/{unitId}/undo", "GET /api/projects/{projectId}/curation/coverage", "GET /api/projects/{projectId}/curation/answers/{runId}",
  "POST /api/projects/{projectId}/spores/{sporeId}/retire", "POST /api/projects/{projectId}/spores/{sporeId}/restore", "POST /api/projects/{projectId}/spores/{sporeId}/erase",
  "POST /api/transcripts/reread", "GET /api/transcripts/reread/{jobId}", "GET /api/attention", "PUT /api/settings/{leaf}", "DELETE /api/settings/{leaf}",
  "GET /api/projects/{projectId}/capabilities", "GET /api/projects/{projectId}/repository", "GET /api/projects/{projectId}/repository/remote",
  "POST /api/projects/{projectId}/repository/remote", "PUT /api/projects/{projectId}/repository", "DELETE /api/projects/{projectId}/repository",
  "GET /api/projects/{projectId}/release-provenance", "PUT /api/projects/{projectId}/release-provenance", "POST /api/projects/{projectId}/release-provenance/check",
  "PUT /api/projects/{projectId}/capabilities/{capability}",
  "GET /api/sessions", "GET /api/spores", "GET /api/plans", "GET /api/search", "GET /api/tasks/names", "GET /api/tasks/start", "GET /api/tasks", "GET /api/work", "GET /api/work/now",
  "GET /api/runs/hours", "GET /api/runs/finished",
  "GET /api/runners", "GET /api/runners/removed", "GET /api/runners/{runnerId}/runs", "POST /members/projects/list", "POST /members/status", "GET /api/status", "GET /api/projects",
  "GET /api/agents", "GET /api/kpis", "GET /api/setup", "GET /api/presence", "GET /api/embedding/switch", "GET /api/embedding/passed-over",
  "POST /tokens/refresh", "POST /members/credential/revoke", "POST /members/harnesses/report", "POST /members/settings", "GET /api/credentials", "POST /api/credentials/{id}/revoke",
  "GET /api/credentials/{id}/activity", "GET /api/machines", "GET /api/machines/{machineId}", "GET /api/machines/{machineId}/activity", "POST /api/machines/{machineId}/stop",
  "PATCH /api/machines/{machineId}", "GET /api/machines/{machineId}/settings", "PUT /api/machines/{machineId}/settings/{leaf}",
  "POST /api/device/preview", "POST /api/device/approve", "POST /api/device/deny", "GET /members/raw-claims", "POST /members/raw-claims", "GET /members/ownership",
  "POST /members/ownership", "POST /members/ownership/transfer", "GET /members/roles", "POST /members/roles", "POST /api/ownership/transfer", "POST /api/members/{memberId}/role",
  "GET /api/raw-claims", "POST /api/raw-claims", "GET /api/ownership", "POST /api/ownership", "GET /api/members", "POST /api/members/{memberId}/revoke",
  "POST /api/members/{memberId}/link-github", "GET /api/enrollment", "POST /api/enrollment", "POST /api/enrollment/{id}/revoke",
  "GET /api/settings", "POST /api/settings/agent.tasks/repair", "PATCH /api/settings/agent.tasks", "PUT /api/embedding", "GET /api/decision-models", "PUT /api/quick-jobs/answerer",
  "POST /api/embedding/switch", "POST /api/embedding/switch/estimate", "DELETE /api/embedding/switch/{switchId}", "POST /api/embedding/switch/{switchId}/resume", "GET /api/secrets",
  "PUT /api/secrets/{name}", "DELETE /api/secrets/{name}",
  "POST /members/link-github", "POST /members/projects", "POST /members/projects/by-remote", "POST /api/projects",
  "POST /members/projects/resolve", "POST /members/uncaptured", "POST /members/uncaptured/state", "GET /api/uncaptured", "POST /api/uncaptured/{machineId}/{rootKey}/connect",
  "POST /api/uncaptured/{machineId}/{rootKey}/dismiss", "POST /api/uncaptured/{machineId}/{rootKey}/restore",
  "POST /events",
  "POST /blobs/{sha256}",
  "POST /import/plan", "POST /import/legacy-history", "POST /spores/save", "POST /spores/list", "POST /spores/get", "POST /spores/resolve", "POST /context/discard",
  "POST /context/prompt", "POST /context/session",
  "POST /mcp", "myco_cortex projects_activity",
  "myco_search *", "myco_cortex instructions", "myco_cortex canopy_map", "myco_cortex prompt_preview", "myco_cortex storage", "myco_cortex decision_models", "myco_sessions list",
  "myco_sessions get", "myco_skills list", "myco_skills get", "myco_agent runs", "myco_agent run",
  "myco_plans list", "myco_plans get", "myco_plans save", "myco_spores list", "myco_spores get", "myco_spores save", "myco_spores supersede", "myco_spores consolidate",
  "myco_spores obsolete", "myco_spores erase", "myco_outcomes list", "myco_outcomes report",
  "myco_run report", "myco_run state_get", "myco_run state_set", "myco_run_spores list", "myco_run_spores get", "myco_run_sessions list", "myco_run_sessions material",
  "myco_run_sessions title", "myco_run_map get", "myco_run_map write", "myco_run_curation answer", "myco_run_plans resolve", "myco_run_cards material", "myco_run_cards get",
  "myco_run_cards write", "myco_run_learning material", "myco_run_learning get", "myco_run_learning complete",
  "POST /auth/device/start", "POST /auth/device/poll", "GET /health", "POST /members/join", "GET /auth/me", "POST /auth/link", "GET /auth/login", "GET /auth/callback",
  "GET /auth/github-app/installed", "POST /auth/logout",
  "POST /v1/traces", "POST /v1/logs", "POST /v1/metrics", "GET /api/telemetry/keys", "POST /api/telemetry/keys", "DELETE /api/telemetry/keys/{keyId}",
  "POST /api/telemetry/keys/{keyId}/revoke", "POST /api/telemetry/keys/{keyId}/rotate",
  "POST /api/device/approve-runner", "POST /auth/runner/start", "POST /auth/runner/poll", "POST /runners/contact", "POST /runners/rotate", "GET /api/runners/check",
  "GET /api/runners/agents", "POST /api/runners/sign-in", "POST /api/runners/{runnerId}/update", "POST /api/runners/{runnerId}/sign-in", "POST /api/runners/{runnerId}/rename",
  "POST /api/runners/{runnerId}/recredential", "POST /api/runners/{runnerId}/pause", "POST /api/runners/{runnerId}/resume", "POST /api/runners/{runnerId}/remove", "POST /worker/claim",
  "POST /worker/models",
  "POST /worker/lease", "POST /worker/end", "POST /worker/steps", "POST /worker/repository",
  "POST /runs/claim", "POST /runs/update", "POST /runs/report", "POST /runs/embedding-step",
  "POST /api/wake", "GET /api/storage-cleanup", "PATCH /api/storage-cleanup", "GET /api/storage", "GET /api/maintenance", "POST /api/maintenance/{check}/run",
  "GET /api/titling-backfill", "PUT /api/titling-backfill", "GET /api/diagnostics", "PUT /api/agents/{agentId}", "POST /api/recovery/exports", "GET /api/recovery/exports",
  "POST /api/recovery/exports/forget-unsettled", "POST /api/backups", "GET /api/backups", "POST /api/backups/{backupId}/restore-preview", "POST /api/backups/{backupId}/restore",
  "POST /api/backups/{backupId}/pin", "POST /api/backups/{backupId}/verify", "GET /api/backups/{backupId}/artifact", "GET /api/backups/restores/{restoreId}",
  "POST /api/backups/restores/{restoreId}/stop", "POST /api/backups/restores/{restoreId}/continue", "POST /api/backups/restore-upload", "GET /api/github-app",
  "GET /api/github-app/installations", "GET /api/repositories", "POST /api/github-app/connect", "GET /api/github-app/remote-projects",
  "GET /api/github-app/installations/{installationId}/repositories", "POST /api/github-app/accounts", "DELETE /api/github-app/accounts/{accountId}"
];

const arms = ['handler', 'credential', 'deployment', 'unbound', 'grant', 'run', 'runner'] as const;

function unmoved(entry: { authorization: AuthorizationDeclaration }) {
  const callbacks = arms.filter(key => key in entry).map(key => Reflect.get(entry, key));
  if (!callbacks.length) throw new Error('Missing dispatch arm');
  return callbacks.some(callback => !isOperationHandler(callback, entry.authorization));
}

function sources(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? sources(file) : entry.name.endsWith('.ts') ? [file] : [];
  });
}

function boundaryViolations(source: string, module: string): string[] {
  const ast = ts.createSourceFile(module, source, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  const blobAliases = new Set(['blobs']);
  const registryAliases = new Set(['entry', 'route']);
  const blobCalls = new Set<string>();
  const dispatchCalls = new Set<string>();
  const dispatchProperties = new Set<string>(arms);
  const unwrap = (node: ts.Expression): ts.Expression => {
    while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)
      || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
    return node;
  };
  const access = (node: ts.Expression): { receiver: ts.Expression; property: string | undefined } | null => {
    node = unwrap(node);
    if (ts.isPropertyAccessExpression(node)) return { receiver: node.expression, property: node.name.text };
    if (ts.isElementAccessExpression(node)) {
      const property = node.argumentExpression && unwrap(node.argumentExpression);
      return { receiver: node.expression, property: property && (ts.isStringLiteral(property) || ts.isNoSubstitutionTemplateLiteral(property)) ? property.text : undefined };
    }
    return null;
  };
  const isBlob = (node: ts.Expression): boolean => {
    node = unwrap(node);
    return ts.isIdentifier(node) && blobAliases.has(node.text) || access(node)?.property === 'blobs';
  };
  const isRegistry = (node: ts.Expression): boolean => {
    node = unwrap(node);
    if (ts.isIdentifier(node)) return registryAliases.has(node.text) || ['ROUTES', 'TOOL_REGISTRY', 'RUN_TOOL_REGISTRY'].includes(node.text);
    const held = access(node);
    return held !== null && (isRegistry(held.receiver) || held.property === 'route' && unwrap(held.receiver).getText(ast) === 'matched');
  };
  const isBlobCall = (node: ts.Expression): boolean => {
    node = unwrap(node);
    if (ts.isIdentifier(node)) return blobCalls.has(node.text);
    const held = access(node);
    if (held && isBlob(held.receiver) && (held.property === 'get' || held.property === undefined)) return true;
    if (held && (held.property === undefined || held.property === 'call' || held.property === 'apply') && isBlobCall(held.receiver)) return true;
    return ts.isCallExpression(node) && access(node.expression)?.property === 'bind'
      && isBlobCall(access(node.expression)!.receiver);
  };
  const isDispatchCall = (node: ts.Expression): boolean => {
    node = unwrap(node);
    if (ts.isIdentifier(node)) return dispatchCalls.has(node.text);
    const held = access(node);
    if (held && (held.property === 'handler' || isRegistry(held.receiver) && (held.property === undefined || dispatchProperties.has(held.property)))) return true;
    if (held && (held.property === undefined || held.property === 'call' || held.property === 'apply') && isDispatchCall(held.receiver)) return true;
    return ts.isCallExpression(node) && access(node.expression)?.property === 'bind'
      && isDispatchCall(access(node.expression)!.receiver);
  };
  const remember = (name: string, expression: ts.Expression): void => {
    if (isBlob(expression)) blobAliases.add(name);
    if (isRegistry(expression)) registryAliases.add(name);
    if (isBlobCall(expression)) blobCalls.add(name);
    if (isDispatchCall(expression)) dispatchCalls.add(name);
  };
  const aliases = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) remember(node.name.text, node.initializer);
      else if (ts.isObjectBindingPattern(node.name)) {
        for (const item of node.name.elements) {
          if (!ts.isIdentifier(item.name)) continue;
          if (item.dotDotDotToken) { remember(item.name.text, node.initializer); continue; }
          const computed = item.propertyName !== undefined && ts.isComputedPropertyName(item.propertyName);
          const property = item.propertyName && ts.isComputedPropertyName(item.propertyName)
            ? unwrap(item.propertyName.expression) : item.propertyName ?? item.name;
          const name = ts.isIdentifier(property) && !computed || ts.isStringLiteral(property) || ts.isNoSubstitutionTemplateLiteral(property) ? property.text : undefined;
          if (name === 'blobs') blobAliases.add(item.name.text);
          if (name === 'route' && unwrap(node.initializer).getText(ast) === 'matched') registryAliases.add(item.name.text);
          if (isBlob(node.initializer) && (name === 'get' || name === undefined)) blobCalls.add(item.name.text);
          if (isRegistry(node.initializer) && (name === undefined || dispatchProperties.has(name))) dispatchCalls.add(item.name.text);
        }
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      remember(node.left.text, node.right);
    }
    ts.forEachChild(node, aliases);
  };
  let priorAliases = -1;
  while (priorAliases !== blobAliases.size + registryAliases.size + blobCalls.size + dispatchCalls.size) {
    priorAliases = blobAliases.size + registryAliases.size + blobCalls.size + dispatchCalls.size;
    aliases(ast);
  }
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const binding = node.importClause?.namedBindings;
      if (!node.importClause?.isTypeOnly && binding && ts.isNamedImports(binding)) {
        for (const imported of binding.elements) {
          const name = (imported.propertyName ?? imported.name).text;
          if (!imported.isTypeOnly && /^handle[A-Z]/.test(name) && !DECLARING_MODULES.has(module)) {
            violations.push(`${module}: handler import ${name} outside declaring registry`);
          }
        }
      }
      if (binding && ts.isNamespaceImport(binding) && /(?:\/api\/|\/tools\/)/.test(node.moduleSpecifier.text)) {
        violations.push(`${module}: handler namespace import`);
      }
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments[0] && ts.isStringLiteral(node.arguments[0])
      && /(?:\/api\/|\/tools\/)/.test(node.arguments[0].text)) {
      violations.push(`${module}: dynamic handler import`);
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
      && /(?:\/api\/|\/tools\/)/.test(node.moduleSpecifier.text) && !node.isTypeOnly) {
      violations.push(`${module}: handler re-export outside declaring registry`);
    }
    if (ts.isCallExpression(node)) {
      if (isDispatchCall(node.expression) && module !== 'pipeline.ts' && module !== 'mcp/server.ts') {
        violations.push(`${module}: registry dispatch outside authorization chokepoint`);
      }
      if (isBlobCall(node.expression) && !RAW_READ_CAPABILITIES.has(module)) {
        violations.push(`${module}: blob read outside declared serving/processing/backup capability`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return violations;
}

function validDeclaration(where: string, declaration: AuthorizationDeclaration | undefined, transport: 'http' | 'mcp'): void {
  expect({ where, declared: validOperation(declaration) }).toEqual({ where, declared: true });
  if (!declaration) throw new Error(`${where}: authorization missing`);
  expect({ where, transport: declaration.transport }).toEqual({ where, transport });
  expect({ where, recognized: RESOURCE_KINDS.includes(declaration.resource) }).toEqual({ where, recognized: true });
  expect(declaration.subjects.length).toBeGreaterThan(0);
  expect(new Set(declaration.subjects).size).toBe(declaration.subjects.length);
  for (const subject of declaration.subjects) expect(SUBJECT_KINDS.includes(subject)).toBe(true);
  expect(['deployment', 'project', 'machine', 'credential', 'member', 'run', 'raw', 'protocol', 'enrollment', 'self-enrollment', 'runner']).toContain(declaration.resolver);
  expect(RESOURCE_RESOLVERS[declaration.resource]).toContain(declaration.resolver);
  const actions = typeof declaration.action === 'string' ? [declaration.action] : declaration.action.actions;
  expect(actions.length).toBeGreaterThan(0);
  expect(new Set(actions).size).toBe(actions.length);
  for (const action of actions) {
    expect({ where, action, known: ACTIONS.includes(action), valid: supportsAction(declaration.resource, action) })
      .toEqual({ where, action, known: true, valid: true });
  }
  if (typeof declaration.action !== 'string') expect(typeof declaration.action.resolve).toBe('function');
}

describe('authorization registry and bypass boundary', () => {
  it('pins exactly the registrations with any broad dispatch arm', () => {
    const actual = ROUTES.filter(unmoved).map(route => `${route.method} ${route.path}`);
    for (const registry of [TOOL_REGISTRY, RUN_TOOL_REGISTRY]) {
      for (const [tool, entry] of Object.entries(registry)) {
        for (const [op, operation] of Object.entries(entry.ops)) {
          if (!('notServed' in operation) && unmoved(operation)) actual.push(`${tool} ${op}`);
        }
      }
    }
    expect(new Set(UNMOVED).size).toBe(UNMOVED.length);
    expect(actual.sort()).toEqual([...UNMOVED].sort());
  });

  it('follows registry factories and deferred work to independent authority', () => {
    expect(authorityPaths([...DECLARING_MODULES])).toEqual([]);
    expect(throughBarrel("export * from '../platform/bun/sqlite.js'")).toHaveLength(1);
    expect(throughBarrel("export const later = () => import('../platform/cloudflare/env.js')")).toContainEqual(expect.stringContaining('sessions.ts -> ../platform/cloudflare/env.js'));
    expect(throughBarrel("export const later = name => require(name)")).toHaveLength(1);
    for (const body of [
      "import('../pipeline.js').then(m => m.createServer)", "import.meta.require('../platform/bun/sqlite.js')", 'import.meta.require(name)',
      'export let shared', 'var held: any', 'const held: { db?: RelationalStore } = {}', 'const stores = new Map<string, RelationalStore>()',
    ]) expect(throughBarrel(body), body).not.toEqual([]);
    expect(throughBarrel("import type { ServerEnv } from '../platform/cloudflare/env.js'; import './access.js'; export const id = x => x")).toEqual([]);
  });

  it('declares every live and retired HTTP route exactly once on the dispatch tables', () => {
    if (false) {
      const one = httpPolicy({ kind: 'path' }, 'processed', 'read', 'project');
      const mine = httpPolicy({ kind: 'set', selector: 'mine' }, 'directory', 'read', 'deployment');
      const self = httpPolicy({ kind: 'self' }, 'directory', 'read', 'deployment');
      const scope = ({} as Authorized).scope;
      if (scope.kind === 'one') {
        // @ts-expect-error A copy lacks the private Project brand.
        ({ ...scope }) satisfies ReadScope;
        // @ts-expect-error A single destination cannot authorize a collection.
        scope satisfies ProjectSet;
      }
      // @ts-expect-error A relation alone cannot issue a Project set.
      ({ kind: 'set', relation: { kind: 'unrestricted' } }) satisfies ProjectSet;
      type Reader = OperationHandler<typeof one, 'member', 'cursor', Response, Response>;
      const read: Reader = async (input, port) => {
        // @ts-expect-error A selector is not a decoded cursor.
        input.projectId;
        // @ts-expect-error An attempt cannot be supplied by the handler.
        return port.result({ attempt: 1 });
      };
      operationHandler(one, 'member', ['cursor'], read);
      // @ts-expect-error This declaration admits members only.
      operationHandler(one, 'grant', ['cursor'], read);
      // @ts-expect-error A self operation cannot satisfy a directory port.
      operationHandler(self, 'member', [], {} as OperationHandler<typeof mine, 'member', never, Response, Response>);
      // @ts-expect-error A handler cannot require the environment.
      (async (env: ServerEnv) => new Response()) satisfies Reader;
      // @ts-expect-error A handler cannot require a database.
      (async (db: ServerEnv['db']) => new Response()) satisfies Reader;
      // @ts-expect-error A handler cannot require blob storage.
      (async (blobs: ServerEnv['blobs']) => new Response()) satisfies Reader;
      // @ts-expect-error A handler cannot require the original request.
      (async (request: Request) => new Response()) satisfies Reader;
      const { source, ...withoutSource } = ROUTES[0]!.authorization;
      // @ts-expect-error Each operation requires an explicit source.
      withoutSource satisfies AuthorizationDeclaration;
      const wrongPath = { path: '/api/projects/{projectId}', authorization: { ...withoutSource, source: { kind: 'server' } } } as const;
      // @ts-expect-error A Project path requires the path source.
      wrongPath satisfies CheckedRoute<typeof wrongPath>;
      const write = toolPolicy({ kind: 'argumentThenHeader' }, 'spore', 'edit');
      // @ts-expect-error Tool declarations cannot authorize HTTP routes.
      write satisfies Route['authorization'];
      // @ts-expect-error Writes declare the fields that require masking.
      ({ authorization: write, handler: async () => ({}) }) satisfies RegistryEntry;
    }
    const names = [...ROUTES, ...RETIRED_ROUTES].map((route) => `${route.method} ${route.path}`);
    expect(new Set(names).size).toBe(names.length);
    for (const route of ROUTES) validDeclaration(`${route.method} ${route.path}`, route.authorization, 'http');
    for (const route of RETIRED_ROUTES) expect('authorization' in route).toBe(false);
    expect(ROUTES.length).toBeGreaterThan(150);
    expect(RETIRED_ROUTES.length).toBeGreaterThan(0);
  });

  it('covers both MCP registries and every operation enum, including unserved operations', () => {
    const surfaces: Array<{ registry: Record<string, { ops: Record<string, RegistryEntry> }>; definitions: readonly ToolDefinition[] }> = [
      { registry: TOOL_REGISTRY, definitions: TOOL_DEFINITIONS },
      { registry: RUN_TOOL_REGISTRY, definitions: RUN_DEFINITIONS },
    ];
    for (const { registry, definitions } of surfaces) {
      expect(Object.keys(registry).sort()).toEqual(definitions.map((def) => String(def.name)).sort());
      for (const definition of definitions) {
        const registered = registry[definition.name];
        const operation = definition.inputSchema.properties.op;
        const expected = operation?.enum === undefined ? [NO_OP] : operation.enum.filter((op): op is string => typeof op === 'string');
        expect(Object.keys(registered.ops).sort()).toEqual(expected.sort());
        for (const [op, entry] of Object.entries(registered.ops)) {
          validDeclaration(`${definition.name}.${op}`, entry.authorization, 'mcp');
          if ('notServed' in entry) {
            expect(entry.authorization.resource).toBe('protocol');
            expect(entry.authorization.action).toBe('never');
          }
        }
      }
    }
  });

  it('admits a runner on the worker control plane and its own routes alone, a registration on its two enrollment routes alone, and neither on any MCP operation', () => {
    const declaring = (kind: 'runner' | 'runner-registration') => ROUTES
      .filter((route) => route.authorization.subjects.includes(kind)).map((route) => `${route.method} ${route.path}`).sort();
    expect(declaring('runner')).toEqual([
      'POST /runners/contact', 'POST /runners/rotate',
      'POST /worker/claim', 'POST /worker/end', 'POST /worker/lease', 'POST /worker/models', 'POST /worker/repository', 'POST /worker/steps',
    ]);
    expect(declaring('runner-registration')).toEqual(['POST /auth/runner/poll', 'POST /auth/runner/start']);
    for (const route of ROUTES.filter((r) => r.authorization.subjects.includes('runner'))) {
      expect({ route: route.path, resource: route.authorization.resource }).toEqual({ route: route.path, resource: route.path.startsWith('/worker/') ? 'queue' : 'runner' });
    }
    for (const registry of [TOOL_REGISTRY, RUN_TOOL_REGISTRY]) {
      for (const [tool, entry] of Object.entries(registry)) {
        for (const [op, operation] of Object.entries(entry.ops)) {
          const subjects = operation.authorization.subjects.filter((subject) => subject === 'runner' || subject === 'runner-registration');
          expect({ tool, op, subjects }).toEqual({ tool, op, subjects: [] });
        }
      }
    }
  });

  it('keeps the run-only surface unavailable to members and grants', () => {
    for (const entry of Object.values(RUN_TOOL_REGISTRY)) {
      for (const operation of Object.values(entry.ops)) {
        expect(operation.authorization.subjects).toEqual(['run']);
        expect(operation.authorization.resource).toBe('run');
        expect(operation.authorization.resolver).toBe('run');
      }
    }
    for (const tool of Object.values(TOOL_REGISTRY)) {
      for (const operation of Object.values(tool.ops)) {
        const action = operation.authorization.action;
        const actions = typeof action === 'string' ? [action] : action.actions;
        expect(actions.some((value) => ['admin', 'owner', 'dispatch', 'cancel', 'execute'].includes(value))).toBe(false);
      }
    }
  });

  it('permits handler imports only in their declaring registries and raw reads only in sanctioned capabilities', () => {
    const violations = sources(ROOT).flatMap((file) => boundaryViolations(fs.readFileSync(file, 'utf8'), path.relative(ROOT, file)));
    expect(violations).toEqual([]);
  });

  it('binds every exported HTTP/tool handler to its existing declaring registry', () => {
    const imported = new Set<string>();
    for (const module of DECLARING_MODULES) {
      const ast = ts.createSourceFile(module, read(module), ts.ScriptTarget.Latest, true);
      for (const statement of ast.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
        const bindings = statement.importClause?.namedBindings;
        if (!bindings || !ts.isNamedImports(bindings)) continue;
        const target = path.resolve(ROOT, path.dirname(module), statement.moduleSpecifier.text.replace(/\.js$/, '.ts'));
        for (const item of bindings.elements) {
          if (item.isTypeOnly) continue;
          const name = (item.propertyName ?? item.name).text;
          if (!/^handle[A-Z]/.test(name)) continue;
          imported.add(`${target}:${name}`);
          let references = 0;
          const visit = (node: ts.Node): void => {
            if (ts.isImportDeclaration(node)) return;
            if (ts.isIdentifier(node) && node.text === item.name.text) references += 1;
            ts.forEachChild(node, visit);
          };
          visit(ast);
          expect({ module, name, registered: references > 0 }).toEqual({ module, name, registered: true });
        }
      }
    }
    const unregistered: string[] = [];
    for (const filename of sources(ROOT)) {
      const module = path.relative(ROOT, filename);
      if (!/^(?:api\/|auth\/|ingest\/|mcp\/tools\/|mcp\/http\.ts$)/.test(module)) continue;
      const ast = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true);
      for (const statement of ast.statements) {
        if (!ts.canHaveModifiers(statement) || !ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
        const names = ts.isFunctionDeclaration(statement) && statement.name ? [statement.name.text]
          : ts.isVariableStatement(statement) ? statement.declarationList.declarations.flatMap((declaration) => ts.isIdentifier(declaration.name) ? [declaration.name.text] : []) : [];
        for (const name of names) {
          if (/^handle[A-Z]/.test(name) && !imported.has(`${filename}:${name}`)) unregistered.push(`${path.relative(ROOT, filename)}:${name}`);
        }
      }
    }
    expect(unregistered).toEqual([]);
  });

  it('detects handler aliases, namespace/re-export bypasses, direct dispatch and blob reads in a new entry point', () => {
    for (const source of [
      "import { handleSaveSpore as save } from './api/spores.js'; save(env, ctx);",
      "import * as api from './api/spores.js'; api.handleSaveSpore(env, ctx);",
      "export { handleSaveSpore } from './api/spores.js';",
      "const handler = await import('./api/spores.js');",
      'entry.handler(input, context);', 'route.handler(env, context);', 'route.run(env, context);',
      'env.blobs.get(key);', 'blobs.get(key);', 'const raw = env.blobs; raw.get(key);',
      "route['handler'](env, ctx);", 'route[operation](env, ctx);', 'entry[operation](input, ctx);',
      "env.blobs['get'](key);", "env['blobs'].get(key);", "env['blobs']['get'](key);",
      "const raw = env['blobs']; raw.get(key);", 'env.blobs[operation](key);',
      "const raw = env['blobs']; const copy = raw; copy[operation](key);",
      "let raw; raw = env['blobs']; raw['get'](key);",
      "const { blobs: raw } = env; raw['get'](key);", 'const { get: load } = env.blobs; load(key);',
      "const { ['get']: load } = env.blobs; load(key);",
      'const { [operation]: load } = env.blobs; load(key);', 'const load = env.blobs.get; load(key);',
      'const load = env.blobs.get.bind(env.blobs); load(key);',
      'const load = env.blobs.get; load.call(env.blobs, key);',
      'const { handler: invoke } = route; invoke(env, ctx);', 'const invoke = route.handler; invoke(env, ctx);',
      'const invoke = route.handler; invoke[operation](env, ctx);',
      'const current = route; current[operation](env, ctx);', "matched['route']['handler'](env, ctx);",
      'TOOL_REGISTRY[tool].ops[op][operation](input, ctx);',
    ]) expect(boundaryViolations(source, 'new-entry.ts').length).toBeGreaterThan(0);
    expect(boundaryViolations("import type { MemberHandler } from './routes.js';", 'new-entry.ts')).toEqual([]);
    expect(boundaryViolations('env.blobs.get(key);', 'core/raw-resources.ts')).toEqual([]);
    expect(boundaryViolations("const raw = env['blobs']; raw['get'](key);", 'core/raw-resources.ts')).toEqual([]);
    expect(boundaryViolations("route['handler'](env, ctx);", 'pipeline.ts')).toEqual([]);
    expect(boundaryViolations('env.blobs.put(key, bytes);', 'new-entry.ts')).toEqual([]);
    expect(boundaryViolations("const { ['put']: save } = env.blobs; save(key, bytes);", 'new-entry.ts')).toEqual([]);
    expect(boundaryViolations('ordinary.get(key); database.run();', 'new-entry.ts')).toEqual([]);
  });

  it('serves raw resources through the uploader capability and keeps the pipeline and MCP dispatch tied to authorization', () => {
    expect(read('api/blobs.ts')).toContain('RawResourceReader');
    expect(read('api/sessions.ts')).toContain('RawResourceReader');
    expect(read('core/raw-resources.ts')).toMatch(/authorize\(/);
    expect(read('pipeline.ts')).toContain('authorizeHttp');
    expect(read('mcp/server.ts')).toContain('authorizeTool');
  });

  it('reports the complete registry coverage', () => {
    const memberOps = Object.values(TOOL_REGISTRY).reduce((n, entry) => n + Object.keys(entry.ops).length, 0);
    const runOps = Object.values(RUN_TOOL_REGISTRY).reduce((n, entry) => n + Object.keys(entry.ops).length, 0);
    process.stdout.write(`[authorization] routes=${ROUTES.length} retired=${RETIRED_ROUTES.length} member_ops=${memberOps} run_ops=${runOps}\n`);
    expect(memberOps).toBeGreaterThan(20);
    expect(runOps).toBeGreaterThan(10);
  });
});
