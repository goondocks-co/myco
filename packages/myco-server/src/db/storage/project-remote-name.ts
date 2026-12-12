/** The name of a Project's normalized git remote on this Deployment. */
export function projectRemoteName(remote: string): string {
  const github = /^(?:ssh\.)?github\.com\//.exec(remote);
  if (github === null) return remote;
  // GitHub owner and repository names use ASCII. SQLite's lower() folds the same letters.
  return `github.com/${remote.slice(github[0].length).replace(/[A-Z]/g, (letter) => letter.toLowerCase())}`;
}
