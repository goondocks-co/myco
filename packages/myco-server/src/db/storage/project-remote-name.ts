/** The same name, taken in SQL from a column holding a normalized remote. */
export const projectRemoteNameSql = (remote: string): string => `CASE WHEN ${remote} GLOB 'github.com/*' OR ${remote} GLOB 'ssh.github.com/*'
  THEN 'github.com/' || lower(substr(${remote}, instr(${remote}, '/') + 1)) ELSE ${remote} END`;

/** The name of a Project's normalized git remote on this Deployment. */
export function projectRemoteName(remote: string): string {
  const github = /^(?:ssh\.)?github\.com\//.exec(remote);
  if (github === null) return remote;
  // GitHub owner and repository names use ASCII. SQLite's lower() folds the same letters.
  return `github.com/${remote.slice(github[0].length).replace(/[A-Z]/g, (letter) => letter.toLowerCase())}`;
}
