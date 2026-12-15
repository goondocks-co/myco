import { StreamableHTTPClientTransport, type FetchLike } from '@modelcontextprotocol/client';
import { memberMask } from '../member/capture-mask.js';

/** The MCP client serializes each message before calling fetch. Authentication stays in the headers. */
export function maskedTransport(url: URL, headers: Record<string, string>, mycoHome?: string, send: FetchLike = globalThis.fetch): StreamableHTTPClientTransport {
  const token = new Headers(headers).get('authorization')?.replace(/^Bearer /i, '');
  return new StreamableHTTPClientTransport(url, {
    requestInit: { headers },
    fetch: (input, init) => typeof init?.body === 'string'
      ? send(input, { ...init, body: memberMask(mycoHome, token)(init.body) })
      : send(input, init),
  });
}
