/** The server's plugins: every member reads them for the words on session pages, and an administrator adds, edits and removes them. */
import { isPluginId } from '@goondocks/myco-shared/activity/manifest';
import { administerPlugins, deploymentSummary } from '../auth/operation-handler.js';
import type { PluginRefused } from '../core/plugins.js';
import { ok } from './scope.js';

const STATUS: Readonly<Record<PluginRefused['refused'] | 'malformed', number>> = { malformed: 400, manifest: 422, conflict: 409, too_many: 409, not_found: 404 };
const refused = ({ refused: reason, ...why }: PluginRefused | { refused: 'malformed'; detail: string }): Response => Response.json({ applied: false, reason, ...why }, { status: STATUS[reason] });
const malformed = (detail: string): Response => refused({ refused: 'malformed', detail });
const isRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const saved = (result: { id: string } | PluginRefused): Response => 'refused' in result ? refused(result) : ok({ applied: true, id: result.id });

/** `GET /api/plugins`. */
export const handlePlugins = deploymentSummary('plugins', () => undefined);

/** `PUT /api/plugins`: one plugin by the text of its manifest, new or in place of the one `replaces` names. */
export const handleSavePlugin = administerPlugins('savePlugin', ({ form, fields: { manifest, replaces = null, revision } }) =>
  form !== 'object' || typeof manifest !== 'string' ? malformed('Send the manifest as text')
  : replaces !== null && !isPluginId(replaces) ? malformed('replaces is the id of a plugin')
  : !isRevision(revision) ? malformed('revision is the whole number GET /api/plugins answered')
  : { manifest, replaces, revision }, saved);

/** `DELETE /api/plugins/{pluginId}?revision=`. */
export const handleRemovePlugin = administerPlugins('removePlugin', ({ params, searchParams }) => {
  const revision = Number(searchParams.get('revision') ?? Number.NaN);
  return isRevision(revision) ? { id: params.pluginId!, revision } : malformed('revision is the whole number GET /api/plugins answered');
}, saved);
