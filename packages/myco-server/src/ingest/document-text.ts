import { DocumentFailure } from '../core/document-errors.js';
import type { CaptureMask, ContentStore } from '../core/adapters.js';
import { maskFields } from '../core/capture-mask.js';
import { KINDS, type Payload } from './kinds.js';
import { blobObjectKey } from '../core/blob-objects.js';
import { readVerifiedContentText } from '../core/registered-content.js';
import { contentRegistration, type ContentRegistration } from '../db/storage/content-lifecycle.js';

/** Referenced document bodies and the inline fields they stand for. */
export const DOCUMENT_TEXT_FIELDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  prompt: { blob: 'text' }, response: { blob: 'text' }, plan: { blob: 'content' },
  'tool.use': { blob: 'input', outputBlob: 'output' }, 'tool.failure': { blob: 'input', outputBlob: 'output' },
};

/** Registered document text is decoded only from its verified immutable generation. */
export async function documentText(env: ContentStore, projectId: string, key: string, registration?: ContentRegistration, mode: 'verify' | 'classify' = 'verify'): Promise<string> {
  const blob = registration ?? await contentRegistration(env.db, projectId, key);
  if (blob === null) throw new DocumentFailure('document_event_body_missing');
  return readVerifiedContentText(env, blobObjectKey(projectId, key, blob.generation), blob.size, key, mode);
}

/** Only the catalogue's text and structured fields can contain prose. References keep their identity. */
const references = new Set(['headHash', 'headSha', 'promptKeyHash', 'sourceKey', 'sourceThread', 'sourceRecord']);
const textFields = new Map(KINDS.map(kind => [kind.name, Object.entries(kind.fields)
  .filter(([name, field]) => !references.has(name) && ['string', 'stringArray', 'json', 'mycoResult'].includes(field.bound.type))
  .map(([name]) => name)]));

export function carriesText(kind: string, payload: Payload): boolean {
  return textFields.get(kind)?.some(field => payload[field] !== undefined && payload[field] !== null && payload[field] !== '') ?? false;
}

/** The attachments served as images. Any other attachment downloads, and may hold text. */
const ATTACHMENT_IMAGES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
export const imageAttachment = (mediaType: string): boolean => ATTACHMENT_IMAGES.has(mediaType);

/** Whether the stored media type declares text, which must then decode. Other types are text when their bytes are valid UTF-8. */
export function textAttachment(mediaType: string): boolean {
  const type = mediaType.split(';', 1)[0]!;
  return type.startsWith('text/') || /^(?:application\/(?:json|xml|javascript|x-ndjson|yaml|x-yaml|toml|x-www-form-urlencoded)|[\w.-]+\/[\w.+-]+\+(?:json|xml))$/.test(type);
}

export function maskPayload(mask: CaptureMask, kind: string, payload: Payload): Payload {
  return maskFields(mask, payload, textFields.get(kind) ?? []);
}
