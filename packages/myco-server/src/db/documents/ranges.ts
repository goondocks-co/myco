
/** A logical transcript range selects its archived representation once that transition commits. */
export const archivedTranscriptRangeSql = (project: string, transcript: string, offset: string): string =>
  `EXISTS (SELECT 1 FROM raw_archive_refs r WHERE r.project_id=${project} AND r.transcript_id=${transcript}
    AND r.base_offset=${offset} AND r.source_kind='transcript' AND r.disposition='archived')`;
