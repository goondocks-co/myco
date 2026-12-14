import { isServedTool } from '@myco-server-worker/core/tool-catalogue.js';
import { entryFor, opOf } from '@myco-server-worker/mcp/registry.js';
import { matchRoute } from '@myco-server-worker/routes.js';
import { ZodMiniObject } from 'zod/mini';

type Call = { path: string; method?: string } | { name: string; args: Record<string, unknown> };
export function servedAnswer<T>(call: Call, body: T): T {
  const row = 'path' in call ? matchRoute(call.method ?? 'GET', call.path.split('?')[0]!)?.route
    : isServedTool(call.name) ? entryFor(call.name, opOf(call.name, call.args)) : undefined;
  if (row && 'handler' in row && row.handler && 'answerSchema' in row.handler) {
    if (!(row.handler.answerSchema instanceof ZodMiniObject)) throw new Error('Invalid registered answer schema');
    row.handler.answerSchema.parse(body);
  }
  return body;
}

export async function toolReply(res: Response, name: string, args: Record<string, unknown>) {
  const body = await res.json() as any;
  const result = body.result?.structuredContent?.result;
  return { status: res.status, body, result: body.error || body.result?.isError ? result : servedAnswer({ name, args }, result), error: body.error };
}
