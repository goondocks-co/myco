/** Credential files that can remain in an abandoned allocation from an earlier runner. */
export const RETIRED_RUN_CREDENTIAL_FILES = [
  'cursor-home/cli-config.json',
  'cursor-home/acp-config.json',
  'grok-build-home/auth.json',
  'grok-build-home/config.toml',
] as const;
