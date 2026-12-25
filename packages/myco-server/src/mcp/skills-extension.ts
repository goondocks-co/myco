/**
 * The Myco skill, sent through the MCP skills extension (SEP-2640) to an agent
 * connected with an access key.
 *
 * A machine enrolled with Myco has its skills on disk; a remote reviewer or bot
 * has only this connection. A client that supports the extension lists the skill
 * with its own; one that supports tools alone reads the same text through
 * `myco_skills` (`tools/skills.ts`).
 *
 * The SDK's own extension serves any number of skills from storage, and costs
 * the Worker script more than this one fixed skill does. The answers here are
 * the ones it gives for the protocol revisions the Deployment serves.
 */
import { ProtocolError, ProtocolErrorCode, type Server, type StandardSchemaV1 } from '@modelcontextprotocol/server';
import { CONNECTED_SKILL } from './connected-skill.generated.js';

export { CONNECTED_SKILL };

const EXTENSION_ID = 'io.modelcontextprotocol/skills';
const MARKDOWN = 'text/markdown';

/** Every file of the skill, with the address it is read at. */
export const CONNECTED_FILES = CONNECTED_SKILL.files.map(({ path, digest, size, lines }) => ({
  path, digest, size, uri: `skill://${CONNECTED_SKILL.name}/${path}`, text: lines.join('\n'),
}));

const SKILL = {
  uri: `skill://${CONNECTED_SKILL.name}/SKILL.md`,
  frontmatter: CONNECTED_SKILL.frontmatter,
  resources: CONNECTED_FILES.map(({ uri, digest, size }) => ({ uri, digest, size })),
};

/** The skills methods take a `uri` or nothing that is read; anything else a client sends is left alone, as the protocol asks. */
const PARAMS: StandardSchemaV1<unknown, { uri: string }> = { '~standard': { version: 1, vendor: 'myco', validate: (value: unknown) => ({ value: { uri: String((value as { uri?: unknown } | null)?.uri ?? '') } }) } };

const notServed = (uri: string): ProtocolError => new ProtocolError(ProtocolErrorCode.InvalidParams, `Nothing is served at ${uri}: list the skill's files with skills/list.`);

/** Offers the Myco skill on a server that has not connected yet. */
export function offerSkill(server: Server): void {
  server.registerCapabilities({ resources: {}, extensions: { [EXTENSION_ID]: {} } });
  server.setRequestHandler('skills/list', { params: PARAMS }, async () => ({ skills: [SKILL] }));
  server.setRequestHandler('skills/get', { params: PARAMS }, async ({ uri }) => {
    if (uri !== SKILL.uri) throw notServed(uri);
    return { skill: SKILL };
  });
  server.setRequestHandler('resources/list', async () => ({
    resources: CONNECTED_FILES.map(({ path, uri, size }) => ({ uri, name: `${CONNECTED_SKILL.name}/${path}`, mimeType: MARKDOWN, size })),
  }));
  server.setRequestHandler('resources/templates/list', async () => ({ resourceTemplates: [] }));
  server.setRequestHandler('resources/read', async ({ params: { uri } }) => {
    const file = CONNECTED_FILES.find((served) => served.uri === uri);
    if (file === undefined) throw notServed(uri);
    return { contents: [{ uri, mimeType: MARKDOWN, text: file.text }] };
  });
}
