/**
 * `POST /mcp`: Streamable HTTP MCP for an authenticated principal.
 *
 * The pipeline has authenticated the credential, decided the route and parsed
 * the body. This builds the request the transport expects, with the content and
 * accept headers it requires, and answers through a transport that keeps no
 * session: one POST, one JSON response, per request. A successful `initialize`
 * names `tools.listChanged` and carries a connection hint. A later `tools/call`
 * whose hint names another digest of this caller's tools, from a client that
 * accepts an event stream, is answered as that JSON result preceded by
 * `notifications/tools/list_changed`. A body that is not JSON-RPC is refused in
 * the route's shape, the same envelope the pipeline's own refusals carry.
 *
 * A member, a run's credential and an External Agent grant reach the same
 * answer as whom the route admitted; the tool surface decides what each may
 * call, and a member without a default Project names one at tool dispatch.
 * Nothing here holds a store: each call is decided, and writes, on its own.
 * The hint is never a permission and is not logged.
 */
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { protocolOperation } from '../auth/operation-handler.js';
import { SERVER_PROTOCOL } from '../constants.js';
import { protocolContext } from './context.js';
import {
  acceptsEventStream,
  mintSessionHint,
  noticeThenAnswer,
  offerDigests,
  readSessionHint,
  SESSION_HINT_HEADER,
  singleMethod,
  type OfferKind,
} from './offer-hint.js';
import { createProtocolServer } from './server.js';

/** The refusal an `answered` route gives a body that is not JSON-RPC: the pipeline's shape, the `parse` classifier. */
function jsonRpcRefusal(reason: string, code: string, status: number): Response {
  return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: reason, data: { code } } }, { status });
}

/** True when the parsed body has the one field every JSON-RPC message carries. */
function isJsonRpc(body: unknown): boolean {
  if (Array.isArray(body)) return body.length > 0 && body.every(isJsonRpc);
  return typeof body === 'object' && body !== null && (body as { jsonrpc?: unknown }).jsonrpc === '2.0';
}

function offerKind(kind: 'member' | 'run' | 'grant'): OfferKind {
  return kind;
}

async function successfulInitialize(response: Response): Promise<boolean> {
  if (response.status !== 200) return false;
  const media = response.headers.get('content-type') ?? '';
  if (!media.toLowerCase().includes('application/json')) return false;
  try {
    const body = await response.clone().json() as { result?: unknown; error?: unknown };
    return body.result !== undefined && body.error === undefined;
  } catch {
    return false;
  }
}

export const handleMcp = protocolOperation(async (admission, { env, projectId, body, now, accept, sessionHint }, clock) => {
  if (body === null) return jsonRpcRefusal('body is not JSON', 'parse', 400);
  if (!isJsonRpc(body.json)) return jsonRpcRefusal('body is not a JSON-RPC 2.0 message', 'parse', 400);

  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  // A storage fault inside a call is the Deployment's failure, answered by the
  // pipeline as retryable; the transport's own answer to the throw is discarded.
  let fault: unknown;
  let enteredTool = false;
  const server = createProtocolServer(protocolContext(env, admission, { projectId, now, clock }), String(SERVER_PROTOCOL), (err) => { fault = err; }, () => { enteredTool = true; });
  await server.connect(transport);
  try {
    const request = new Request('https://deployment/mcp', {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    });
    const response = await transport.handleRequest(request, { parsedBody: body.json });
    if (fault !== undefined) throw fault;

    const method = singleMethod(body.json);
    if (method === 'initialize' && await successfulInitialize(response)) {
      const headers = new Headers(response.headers);
      headers.set(SESSION_HINT_HEADER, await mintSessionHint(offerKind(admission.principal.kind)));
      return new Response(response.body, { status: response.status, headers });
    }

    const presented = readSessionHint(sessionHint);
    if (enteredTool && method === 'tools/call' && presented.kind === 'readable' && acceptsEventStream(accept) && response.status === 200) {
      const current = (await offerDigests())[offerKind(admission.principal.kind)];
      if (presented.digest !== current) return noticeThenAnswer(response);
    }
    return response;
  } finally {
    await server.close();
  }
});
