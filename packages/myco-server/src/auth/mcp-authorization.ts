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
  input: ToolInput, name: AnyTool, op: string) {
  const decision = await authorizeOperation(ctx.env.db, declaration?.transport === 'mcp' ? declaration : undefined,
    principalOf(ctx), { projectId: ctx.projectId ?? undefined, body: input, tool: { name, op } }, ctx.now);
  if (decision.kind === 'authorized') return decision;
  switch (decision.code) {
    case 'no_project': throw new ToolError('invalid_input', decision.message);
    case 'write_target': throw new ToolError('invalid_input', `Missing required argument '${PROJECT_PIVOT}' for tool ${name}: a write names the project id or the repository's git remote`);
    case 'no_selector': throw new ToolError('invalid_input', `Missing required argument '${PROJECT_PIVOT}' for tool ${name}: this connection has no default project`);
    default: throw unknownTool(name);
  }
}
