import { TOOL_REGISTRY } from '@myco-server-worker/mcp/registry.js';
import { RUN_TOOL_REGISTRY } from '@myco-server-worker/mcp/run-surface.js';
import { NO_OP, isWriteOp, UNSERVED_OPS, type AnyTool } from '@myco-server-worker/core/tool-catalogue.js';
import type { AuthorizationDeclaration, Action } from '@myco-server-worker/auth/authorization.js';
import { ROUTES, type Route } from '@myco-server-worker/routes.js';

/** Which of the three walks answers for a case. Every case belongs to exactly one. */
export type Walk = 'dashboard' | 'clients' | 'refusals';

/** One route or one tool operation the Deployment serves, read from its registry. */
export interface Case {
  name: string;
  walk: Walk;
  declaration: AuthorizationDeclaration;
  route?: Route;
  tool?: { name: string; op: string; surface: 'member' | 'run' };
  /** Answers without changing the Project's content. A read that records a receipt is still a read. */
  reads: boolean;
  /** How the request says which Projects it is about: one it names, a set the caller may see, or none. */
  projects: 'one' | 'set' | 'none';
  /** Whether a request may name which Project it means. */
  names: boolean;
}

const READ_ACTIONS: ReadonlySet<Action> = new Set<Action>(['read', 'enumerate', 'admin.read', 'claimant.read']);
/** Requests whose action is a read and which end or settle something all the same. Recall, which records what it served and changes nothing a reader sees, is walked as the read it is. */
const RECORDS = new Set(['POST /context/discard', 'POST /members/projects/resolve', 'POST /api/device/preview', 'POST /api/device/deny', 'POST /runners/contact']);

function projectsOf({ source }: AuthorizationDeclaration): Case['projects'] {
  switch (source.kind) {
    case 'set': return 'set';
    case 'path': return source.parameter === 'keyId' ? 'none' : 'one';
    case 'header': case 'query': case 'oneOrServer': case 'place': case 'argumentThenHeader': return 'one';
    case 'body': return source.operation === 'enrollment' ? 'none' : 'one';
    case 'heldRun': return source.control === undefined ? 'one' : 'none';
    default: return 'none';
  }
}

const namesOne = (declaration: AuthorizationDeclaration): boolean => projectsOf(declaration) === 'one' || declaration.source.kind === 'set' && declaration.source.selector === 'namedOrMine';
export const actionsOf = ({ action }: AuthorizationDeclaration): readonly Action[] => typeof action === 'string' ? [action] : action.actions;

function routeCase(route: Route): Case {
  const name = `${route.method} ${route.path}`, declaration = route.authorization;
  const reads = route.method === 'GET' || !RECORDS.has(name) && actionsOf(declaration).every(action => READ_ACTIONS.has(action));
  return { name, declaration, route, reads, projects: projectsOf(declaration), names: namesOne(declaration), walk: !reads ? 'refusals' : route.auth === 'session' ? 'dashboard' : 'clients' };
}

function toolCases(registry: Record<string, { ops: Record<string, { authorization: AuthorizationDeclaration }> }>, surface: 'member' | 'run'): Case[] {
  return Object.entries(registry).flatMap(([tool, { ops }]) => Object.entries(ops).map(([op, { authorization }]): Case => {
    // A report changes the run it closes, though a dry run may file one.
    const reads = !isWriteOp(tool as AnyTool, op) && !(tool === 'myco_run' && op === 'report');
    return { name: op === NO_OP ? tool : `${tool} ${op}`, declaration: authorization, tool: { name: tool, op, surface }, reads,
      projects: projectsOf(authorization), names: namesOne(authorization), walk: reads ? 'clients' : 'refusals' };
  }));
}

/** Every route and tool operation the Deployment declares. */
export const CASES: readonly Case[] = [...ROUTES.map(routeCase), ...toolCases(TOOL_REGISTRY, 'member'), ...toolCases(RUN_TOOL_REGISTRY, 'run')];

/** An operation a Deployment names and answers as not served, to everyone. */
export const unserved = ({ tool }: Case): boolean => tool !== undefined && (UNSERVED_OPS as Record<string, Record<string, string>>)[tool.name]?.[tool.op] !== undefined;
/** Lists every server holds alike, declared over the caller's Projects and drawn from none. Their answers may not move at all. */
export const THE_SAME_EVERYWHERE: ReadonlySet<string> = new Set(['GET /api/tasks/names']);
/** Raw uploads, which only their uploader reads back: in a Project the owner filled, the owner alone. */
export const UPLOADERS_ALONE: ReadonlySet<string> = new Set(['GET /api/projects/{projectId}/blobs/{key}', 'GET /api/projects/{projectId}/sessions/{sessionId}/transcript']);
export const casesOf = (walk: Walk): readonly Case[] => CASES.filter(entry => entry.walk === walk);
