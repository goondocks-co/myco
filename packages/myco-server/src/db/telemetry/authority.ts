/** Reports are withdrawn as soon as the key's revocation is recorded. */
export const liveResolution = (alias: string): string =>
  `EXISTS(SELECT 1 FROM telemetry_keys owner WHERE owner.id=${alias}.key_id AND owner.revoked_at IS NULL)`;
