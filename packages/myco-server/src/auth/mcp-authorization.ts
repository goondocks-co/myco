import { authorizeOperation, operationProjection, type AuthorizationDeclaration } from './authorization.js';
import type { Principal } from './operation-input.js';
import type { ProtocolContext } from '../mcp/context.js';
import { ToolError, unknownTool, type ToolInput } from '../mcp/validate.js';
import { PROJECT_PIVOT, type AnyTool } from '../core/tool-catalogue.js';

function principalOf({ principal, projectId }: ProtocolContext): Principal {
  if (principal.kind === 'grant') return { ...principal, projectId: projectId! };
  return principal;
}

export async function toolProjection(ctx: ProtocolContext) {
  const projection = await operationProjection(ctx.env.db, principalOf(ctx), ctx.now);
  if (!projection) throw unknownTool('tools/list');
  return projection;
}

export async function authorizeTool(ctx: ProtocolContext, declaration: AuthorizationDeclaration | undefined,
  input: ToolInput, name: AnyTool, op: string, notServed?: string) {
  const decision = await authorizeOperation(ctx.env.db, declaration?.transport === 'mcp' ? declaration : undefined,
    principalOf(ctx), { projectId: ctx.projectId ?? undefined, body: input, tool: { name, op } }, ctx.now);
  if (decision.kind === 'authorized') return decision;
  if (decision.code === 'unserved' && notServed !== undefined) {
    throw new ToolError('not_served', notServed === 'never'
      ? `${name} op '${op}' is not offered by a Deployment`
      : `${name} op '${op}' is not yet served by this Deployment (${notServed})`);
  }
  switch (decision.code) {
    case 'no_project': throw new ToolError('invalid_input', decision.message);
    case 'write_target': throw new ToolError('invalid_input', `Missing required argument '${PROJECT_PIVOT}' for tool ${name}: a write names the project id or the repository's git remote`);
    case 'no_selector': throw new ToolError('invalid_input', `Missing required argument '${PROJECT_PIVOT}' for tool ${name}: this connection has no default project`);
    case 'malformed': case 'lookup_miss': case 'not_found': case 'ended':
    case 'unserved': case 'not_admin': case 'fresh_needs_admin': case 'not_owner':
    case 'owner_pending': case 'member_revoked': case 'not_claimant': case 'spore_import':
    case 'bootstrap': case 'credential_edit': case 'no_run': case 'run_scope':
    case 'project_archived': case 'runner_removed':
      throw unknownTool(name);
  }
}
