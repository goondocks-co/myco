/**
 * `myco_skills` over the skills that ship with Myco.
 *
 * The skills are files, not rows: they are the same on every Deployment and the
 * same for every principal, so the answer is read from the generated catalogue
 * rather than from storage. The call is still decided for a Project: a caller
 * naming one it cannot reach is refused as on every other tool, and the tenancy
 * answer does not vary with the shape of the data behind it.
 *
 * The catalogue carries listing text and no bodies: this module is bundled into
 * the Worker script, and bodies would grow it with every skill added. The one
 * exception is the skill on using Myco itself.
 *
 * Where a body can be read differs by principal, so `get` answers differently
 * for each. A machine running the binary holds every body under its Myco home,
 * written there from the binary's own bundle whether or not any plugin is
 * installed. An access key is held by an agent with no copy, so it is sent the
 * Myco skill whole, the same text the skills extension serves
 * (`../skills-extension.ts`), and told plainly that the others are not served.
 */
import { SHIPPED_SKILLS } from '@goondocks/myco-shared/skills';
import { failure } from '../context.js';
import { CONNECTED_FILES, CONNECTED_SKILL } from '../skills-extension.js';
import type { ToolInput } from '../validate.js';
import type { ToolReader } from '../../auth/operation-handler.js';

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

/** The refusal a `status` filter meets: the Deployment serves files, and a file has no status. */
export const NO_STATUS_MESSAGE = 'This deployment serves the skills that ship with Myco, which have no status; drop the status filter.';

/** What an access key is told when it asks for a body the Deployment does not carry. */
export const NO_BODY_FOR_GRANT = `Only the "${CONNECTED_SKILL.name}" skill is served to an access key; this one ships on disk with the Myco binary and plugin.`;

/** A file of the Myco skill, by the id an access key reads it with: the skill's name, or a reference's path under it. */
const connectedFile = (id: string): string | undefined =>
  CONNECTED_FILES.find(({ path }) => id === (path === 'SKILL.md' ? CONNECTED_SKILL.name : `${CONNECTED_SKILL.name}/${path}`))?.text;

const REFERENCE_IDS = CONNECTED_FILES.filter(({ path }) => path !== 'SKILL.md').map(({ path }) => `${CONNECTED_SKILL.name}/${path}`);

/** Where a machine running the binary holds a skill's body, written there by the binary's own bundle. */
export const skillBodyLocation = (name: string): string => `<myco-home>/skills/${name}/SKILL.md`;

export async function handleSkills(input: ToolInput, { grant }: Pick<ToolReader, 'grant'>): Promise<unknown> {
  // A shipped skill has no status. Accepting the filter and answering the whole
  // catalogue would look like a filter that matched everything, which is the
  // silent no-op an argument the handler does not honour always becomes.
  if (input.status !== undefined) return failure(NO_STATUS_MESSAGE);
  if ((input.op ?? 'list') === 'get') {
    const id = str(input.id);
    if (id === undefined) return failure('id is required for op: get');
    const skill = SHIPPED_SKILLS.find((s) => s.name === id);
    const body = grant ? connectedFile(id) : undefined;
    if (skill === undefined) return body === undefined ? failure('Skill not found') : { name: id, body };
    if (grant) return body === undefined ? { ...skill, body: NO_BODY_FOR_GRANT } : { ...skill, body, references: REFERENCE_IDS };
    return { ...skill, body_at: skillBodyLocation(skill.name) };
  }
  const limit = typeof input.limit === 'number' ? input.limit : undefined;
  return limit === undefined ? SHIPPED_SKILLS : SHIPPED_SKILLS.slice(0, Math.max(0, limit));
}
