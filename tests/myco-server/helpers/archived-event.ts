const FIELDS = ['promptId', 'responseId', 'toolCallId', 'blob', 'outputBlob', 'parentPromptId', 'subagentId', 'phase'];

/** What an archived event keeps of its payload: its identity and blob fields, null where the payload has none. */
export const archivedEventMetadata = (payload: Record<string, unknown>): string =>
  JSON.stringify(Object.fromEntries(FIELDS.map(field => [field, typeof payload[field] === 'string' ? payload[field] : null])));
