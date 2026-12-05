import { GITHUB_APP_SETUP_PATH, RETURNED_INSTALLATION_PARAM, type InstalledAnswer } from '@goondocks/myco-shared/github-app-setup';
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
 * What GitHub confirmed of the installation, and the one next step. Anyone can open this address with any installation
 * number, so it states only that GitHub holds the installation and whether it is suspended: the account, what Myco may
 * read and what an administrator does next are on Settings → Repositories, behind sign-in.
 */
function installedPage(answer: Extract<InstalledAnswer, { state: 'installed' }>, installationId: number): Response {
  const next = { words: 'Next: open Settings → Repositories in Myco', href: repositoriesLink(installationId) };
  return answer.suspended
    ? page(`${answer.app.name} is installed, but suspended`, ['GitHub confirms this installation of this server’s App, and that it is suspended: Myco reads nothing through it until it is unsuspended in GitHub.'], next)
    : page(`${answer.app.name} is installed`, ['GitHub confirms this installation of this server’s App on the account you installed it on.', 'Settings → Repositories shows that account, what Myco can read through it, and what is left to do.'], next);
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
