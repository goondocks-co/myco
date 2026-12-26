/**
 * What a session reports it created: a pull request, issue, tag, release or deploy, named by its own id and URL.
 *
 * The report is the only source. Nothing here reads commits, branches, tool output or text to find an artifact; a row
 * exists only where the session's agent or harness declared it. One row per (session, kind, artifact id), minted at
 * report and never updated: the same report again answers the stored row, and the same artifact under a different
 * URL is refused rather than rewritten.
 *
 * The report writer admits every row through `admitArtifact` first, which serializes the incoming URL once. A row the
 * admission refuses is never written.
 *
 * The insert itself requires the session to be held and not deleted, so a report racing the session's deletion either
 * lands before the deletion's batch, which then removes it, or writes nothing.
 */
import type { RelationalStore } from './adapters.js';
import { insertReportedArtifact, reportedArtifact } from '../db/sessions/artifacts.js';
import type { ProjectKey } from '../read/scope.js';

export const ARTIFACT_KINDS = ['pr', 'issue', 'tag', 'release', 'deploy'] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

const ARTIFACT_ID_MAX_BYTES = 256;
const ARTIFACT_URL_MAX_BYTES = 2048;

/** One refusal for each malformed field, naming the shape it takes. */
const ARTIFACT_KIND_REASON = `kind is one of ${ARTIFACT_KINDS.join(', ')}`;
export const ARTIFACT_ID_REASON = `artifact_id is the artifact's own id: not blank, no control characters, at most ${ARTIFACT_ID_MAX_BYTES} bytes`;
export const ARTIFACT_URL_REASON = `url is the artifact's https URL, with no user name or password, at most ${ARTIFACT_URL_MAX_BYTES} bytes`;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
const bytes = (text: string): number => new TextEncoder().encode(text).byteLength;

const isArtifactKind = (value: unknown): value is ArtifactKind => (ARTIFACT_KINDS as readonly unknown[]).includes(value);

/** The URL in its serialized form, or null unless it is an https URL with a host, no credentials and within the bound. */
function serializedUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname === '' || url.username !== '' || url.password !== '') return null;
  return bytes(url.href) > ARTIFACT_URL_MAX_BYTES ? null : url.href;
}

interface AdmittedArtifact {
  kind: ArtifactKind;
  artifactId: string;
  /** Always in its serialized form. */
  url: string;
}

/**
 * The artifact a report may store, its URL serialized, or the one refusal its fields earn.
 */
function admitArtifact(fields: { kind: unknown; artifactId: unknown; url: unknown }): { ok: true; artifact: AdmittedArtifact } | { ok: false; reason: string } {
  if (!isArtifactKind(fields.kind)) return { ok: false, reason: ARTIFACT_KIND_REASON };
  const id = fields.artifactId;
  if (typeof id !== 'string' || id.trim().length === 0 || CONTROL_CHARACTERS.test(id) || bytes(id) > ARTIFACT_ID_MAX_BYTES) return { ok: false, reason: ARTIFACT_ID_REASON };
  const url = serializedUrl(fields.url);
  if (url === null) return { ok: false, reason: ARTIFACT_URL_REASON };
  return { ok: true, artifact: { kind: fields.kind, artifactId: id, url } };
}

export interface SessionArtifactRow {
  id: string;
  sessionId: string;
  kind: ArtifactKind;
  artifactId: string;
  url: string;
  author: string;
  reportedAt: number;
}

export interface ArtifactReport {
  sessionId: string;
  kind: unknown;
  artifactId: unknown;
  url: unknown;
  author: string;
  reportedAt: number;
}

type ReportOutcome =
  | { outcome: 'created' | 'existing'; artifact: SessionArtifactRow }
  | { outcome: 'conflict'; artifact: SessionArtifactRow }
  | { outcome: 'refused'; reason: string }
  | { outcome: 'no_session' };

/** Record one reported artifact once it is admitted, or answer the one already reported under the same session, kind and id. */
export async function reportSessionArtifact(db: RelationalStore, scope: ProjectKey, report: ArtifactReport): Promise<ReportOutcome> {
  const admitted = admitArtifact(report);
  if (!admitted.ok) return { outcome: 'refused', reason: admitted.reason };
  const { kind, artifactId, url } = admitted.artifact;
  const { projectId } = scope;
  const inserted = await insertReportedArtifact(db, { projectId, id: crypto.randomUUID(), sessionId: report.sessionId, kind, artifactId, url,
    author: report.author, reportedAt: report.reportedAt });
  if (inserted !== null) return { outcome: 'created', artifact: inserted };
  const existing = await reportedArtifact(db, projectId, report.sessionId, kind, artifactId);
  if (existing === null) return { outcome: 'no_session' };
  return { outcome: existing.url === url ? 'existing' : 'conflict', artifact: existing };
}
