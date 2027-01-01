/** How harnesses spell a call to a tool of an MCP server. Names no tool. */

/** A call's arguments, which some harnesses record as JSON text. */
export function callArguments(input: unknown): Record<string, unknown> | null {
  if (typeof input === 'string') {
    try { input = JSON.parse(input) as unknown; } catch { return null; }
  }
  return input !== null && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

/** A call as its harness recorded it: the server where the harness names it apart from the tool, else null. */
export interface NamedCall { server: string | null; name: string; input: unknown }

/** The call itself: what it asked for where a harness wraps every MCP call in one of its own, or null where that is not told. */
export function namedCall(toolName: string, input: unknown): NamedCall | null {
  if (toolName !== 'call_mcp_tool') return { server: null, name: toolName, input };
  const request = callArguments(input);
  if (typeof request?.ServerName !== 'string' || typeof request.ToolName !== 'string') return null;
  return { server: request.ServerName, name: request.ToolName, input: request.Arguments };
}

/**
 * The tool `name` designates on `server`, or null where it designates another server's: `<server>-<tool>`, or
 * `…<server>__<tool>`, where a plugin's server is its own name after the plugin's (`mcp__plugin_<plugin>_<server>__…`).
 */
export function toolOnServer(name: string, server: string): string | null {
  const dashed = `${server}-`;
  if (name.startsWith(dashed)) return name.slice(dashed.length);
  const end = name.lastIndexOf('__');
  if (end === -1) return null;
  const before = name.slice(0, end), start = before.lastIndexOf('__');
  const segment = start === -1 ? before : before.slice(start + 2);
  return segment === server || segment.endsWith(`_${server}`) && /^\w+$/.test(segment) ? name.slice(end + 2) : null;
}
