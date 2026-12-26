import { createPrivateKey } from 'node:crypto';
import { GITHUB_APP_KEY_MAX_BYTES, githubAppAccess, gitHubAppPermissionIssues, type GitHubAppIdentity, type GitHubAppOwner } from '@goondocks/myco-shared/github-app';
import { GitHubAppError } from '@goondocks/myco-shared/github-api';
import { GITHUB_APP_SETUP_PATH, githubAppPages, INSTALL_WORDS, keyImportCommands, ownerWords, SETUP_WORDS, type OperatorTarget } from '@goondocks/myco-shared/github-app-setup';

/** Normalize GitHub's PKCS#1 download to the single-line PKCS#8 infrastructure secret. `next` is the exact import command. */
export function normalizeAppKey(pem: string, next: string): string {
  let encoded: string;
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'rsa') throw new Error('RSA required');
    encoded = key.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  } catch { throw new Error(`App key was not installed: a valid RSA private key PEM is required. Next: ${next}`); }
  if (encoded.length > GITHUB_APP_KEY_MAX_BYTES) throw new Error(`App key was not installed: encoded key is ${encoded.length} bytes; limit ${GITHUB_APP_KEY_MAX_BYTES}. Generate a smaller RSA key. Next: ${next}`);
  return encoded;
}

export async function proveAppKey(clientId: string, privateKey: string, fetchImpl: typeof fetch, next: string): Promise<GitHubAppIdentity> {
  let app: GitHubAppIdentity;
  try { app = await githubAppAccess({ clientId, privateKey, fetchImpl }).identity(); } catch (error) {
    if (error instanceof GitHubAppError) throw new Error(`App key was not installed: ${error.message} Next: ${next}`);
    throw error;
  }
  const missing = gitHubAppPermissionIssues(app);
  if (missing.length > 0) throw new Error(`App key was not installed: ${missing.join(', ')}. Next: ${next}`);
  return app;
}

/**
 * The step once the server holds the App's key, as the operator's terminal prints it: install the App on its owner,
 * and what to choose there. GitHub returns the browser to the server, so a server that is not answering is started
 * first; an organization's installation is made by one of its owners.
 */
export function installStep(log: (line: string) => void, app: { slug: string; owner: GitHubAppOwner | null }, timing: 'ready' | 'planned' | 'stopped'): void {
  const pages = githubAppPages(app.slug, app.owner);
  const where = app.owner === null ? '' : ` on ${ownerWords(app.owner)}`;
  const when = timing === 'ready' ? 'Next: ' : timing === 'planned' ? 'Once the server is running, '
    : 'Next: start the server (myco server install --target local), then open this link to ';
  log(`${when}install the App${where}: ${pages.install}`);
  log(`  ${INSTALL_WORDS.reads}`);
  log(`  ${INSTALL_WORDS.choose}`);
  if (app.owner?.type === 'Organization') log(`  ${SETUP_WORDS.organizationInstall(app.owner.login)}`);
}

/** Where a private key that is missing or refused comes from, and the exact command that installs it. */
export function keyImportStep(log: (line: string) => void, options: { target: OperatorTarget; origin: string }): void {
  log(SETUP_WORDS.keyRotation);
  for (const line of keyImportCommands(options.target, options.origin)) log(`  ${line}`);
  log(`Settings → Repositories shows what remains: ${options.origin}${GITHUB_APP_SETUP_PATH}`);
}
