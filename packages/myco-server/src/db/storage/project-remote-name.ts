export { projectRemoteName } from '@goondocks/myco-shared/member-protocol';

/** `projectRemoteName`, taken in SQL from a column holding a normalized remote. */
export const projectRemoteNameSql = (remote: string): string => `CASE WHEN ${remote} GLOB 'github.com/*' OR ${remote} GLOB 'ssh.github.com/*'
  THEN 'github.com/' || lower(substr(${remote}, instr(${remote}, '/') + 1)) ELSE ${remote} END`;
