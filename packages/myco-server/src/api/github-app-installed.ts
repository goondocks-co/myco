import { GITHUB_APP_SETUP_PATH, INSTALL_WORDS, RETURNED_INSTALLATION_PARAM, type InstalledAnswer } from '@goondocks/myco-shared/github-app-setup';
import type { AuthContext } from '../context.js';

const escapeHtml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const INSTALLATION_ID = /^[1-9][0-9]{0,15}$/;

/** Settings → Repositories, carrying the installation GitHub named so the dashboard connects the Projects it reads. */
const repositoriesLink = (installationId: number | null): string => {
  const [path, hash] = GITHUB_APP_SETUP_PATH.split('#');
  return `${path}${installationId === null ? '' : `?${RETURNED_INSTALLATION_PARAM}=${installationId}`}#${hash}`;
};

function page(title: string, paragraphs: string[], next: { words: string; href: string }): Response {
  const body = paragraphs.map((text) => `<p>${escapeHtml(text)}</p>`).join('');
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title><style>:root{color-scheme:light dark}body{font:1.1rem system-ui;max-width:40rem;margin:15vh auto;padding:1.5rem}</style><main><h1>${escapeHtml(title)}</h1>${body}<p><a href="${escapeHtml(next.href)}">${escapeHtml(next.words)}</a></p></main></html>`,
    { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } },
  );
}

/**
 * The paragraphs for an installation GitHub confirmed, and the one next step. Anyone can open this address with any
 * installation number, so the page names no account: Settings → Repositories, behind sign-in, does.
 */
function installedPage(answer: Extract<InstalledAnswer, { state: 'installed' }>, installationId: number): Response {
  const reads = answer.selection === 'all'
    ? 'It can read every repository of the account you installed it on, read-only.'
    : 'It can read the repositories you selected on the account you installed it on, read-only.';
  if (answer.suspended) {
    return page(`${answer.app.name} is installed, but suspended`, ['The installation is suspended in GitHub, so Myco reads none of its repositories until it is unsuspended there.'],
      { words: 'Open Myco', href: '/' });
  }
  return answer.owner
    ? page(`${answer.app.name} is installed`, [reads, `That account owns the App, so Myco uses this installation with no approval. ${INSTALL_WORDS.connects}`],
      { words: 'Next: open Settings → Repositories in Myco', href: repositoriesLink(installationId) })
    : page(`${answer.app.name} is installed`, [reads, 'That account does not own the App, so Myco reads its repositories only once an administrator approves the account.'],
      { words: 'Next: an administrator approves the account in Settings → Repositories', href: repositoriesLink(installationId) });
}

/**
 * `GET /auth/github-app/installed`: the App's setup address, where GitHub returns a person after they install the App or
 * change its repositories. It states what GitHub says now of the installation the address names, read with the App's
 * key; it reads no storage and changes nothing, since anyone can open it with any number.
 */
export async function handleGitHubAppInstalled(request: Request, ctx: AuthContext): Promise<Response> {
  const raw = new URL(request.url).searchParams.get('installation_id') ?? '';
  if (!INSTALLATION_ID.test(raw)) {
    return page('Nothing to show here', ['GitHub returns here after the App is installed, naming the installation. This address names none.'], { words: 'Open Myco', href: '/' });
  }
  const installationId = Number(raw);
  const answer = await ctx.githubInstallation(installationId);
  switch (answer.state) {
    case 'installed': return installedPage(answer, installationId);
    case 'unknown': return page('No such installation', [`GitHub shows no installation ${installationId} of this server’s App. Nothing changed.`], { words: 'Open Myco', href: repositoriesLink(null) });
    case 'unavailable': return page('GitHub could not be asked', [`Myco could not ask GitHub about installation ${installationId}: ${answer.reason}`, 'Nothing changed. Settings → Repositories checks again.'],
      { words: 'Open Settings → Repositories', href: repositoriesLink(installationId) });
  }
}
