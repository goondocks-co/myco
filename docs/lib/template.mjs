import { renderExample } from './demo.mjs';
import { NAV } from './nav.mjs';

const escText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s) => escText(s).replace(/"/g, '&quot;');
const repo = 'https://github.com/goondocks-co/myco';

export function layout({ slug = '', title, description, content, missing = false }) {
  const canonical = 'https://myco.sh/' + slug;
  const pageTitle = escText(title) + ' — Myco';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${pageTitle}</title>
<meta name="description" content="${escAttr(description)}">
${
  missing
    ? '<meta name="robots" content="noindex">'
    : `<link rel="canonical" href="${canonical}">
<meta property="og:url" content="${canonical}">`
}
${slug ? `<link rel="alternate" type="text/markdown" href="/${slug}.md" title="Markdown source">` : ''}
<meta property="og:type" content="${slug ? 'article' : 'website'}">
<meta property="og:site_name" content="Myco">
<meta property="og:title" content="${escAttr(title)} — Myco">
<meta property="og:description" content="${escAttr(description)}">
<meta property="og:image" content="https://myco.sh/assets/myco-hero-wide.jpg">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" type="image/svg+xml" href="/assets/favicon-sage.svg">
<link rel="stylesheet" href="/colors_and_type.css">
<link rel="stylesheet" href="/site.css">
${slug ? '<link rel="stylesheet" href="/docs.css">' : ''}
<script defer src="/site.js"></script>
</head>
<body>
<header><div class="wrap">
  <a href="/" class="logo" aria-label="Myco home"><svg viewBox="0 0 36 36" width="34" height="34" fill="currentColor"><path d="M4 30V6L18 20 32 6V30" fill="none" stroke="currentColor" stroke-width="3.5"></path><circle cx="4" cy="6" r="4" fill="var(--rust)"></circle><circle cx="32" cy="6" r="4" fill="var(--rust)"></circle><circle cx="18" cy="20" r="4"></circle><circle cx="4" cy="30" r="4"></circle><circle cx="32" cy="30" r="4"></circle></svg>myco</a>
  <nav aria-label="Main">
    <a href="/#how">How it works</a>
    <a href="/#your-myco">Dashboard</a>
    <a href="/#docs">Docs</a>
    <a href="${repo}">GitHub ↗</a>
  </nav>
  <a href="/start" class="btn">Get started <span>↗</span></a>
</div></header>
${content}
<footer class="wrap">
<span>Myco &nbsp; / &nbsp; <a href="${repo}/blob/main/LICENSE">Apache 2.0</a></span>
<a href="/llms.txt">llms.txt</a>
<a href="${repo}/blob/main/FUNDING.md">Support Myco ↗</a>
<a href="${repo}/blob/main/CONTRIBUTING.md">Contribute ↗</a>
</footer>
</body>
</html>`;
}

function directory(currentSlug) {
  const groups = currentSlug ? NAV : NAV.slice(1);
  return groups.map(
    ({ group, items }) => `<section>
    <h3>${escText(group)}</h3>
    ${items
      .filter((item) => currentSlug || !item.docsOnly)
      .map(
        ({
          slug,
          title,
          summary,
        }) => `<a href="/${slug}"${slug === currentSlug ? ' aria-current="page"' : ''}>
      ${escText(title)}<span${currentSlug ? ' hidden' : ''}>${escText(summary)}</span></a>`,
      )
      .join('\n')}
  </section>`,
  ).join('\n');
}

export function renderHome(source) {
  const paths = NAV[0].items
    .filter((item) => item.slug !== 'start')
    .map(
      ({ slug, title, summary }, i) => `<a href="/${slug}">
    <small>0${i + 1} &nbsp; →</small><h3>${escText(title)}</h3>${escText(summary)}</a>`,
    )
    .join('\n');
  const body = source
    .replace('<!-- example -->', renderExample())
    .replace('<!-- paths -->', `<div class="paths">${paths}</div>`)
    .replace('<!-- directory -->', `<div class="groups">${directory()}</div>`);
  return layout({
    title: 'Build in parallel. Keep the why',
    description:
      'Myco turns decisions from coding sessions into shared project knowledge that people, bots and cloud agents can search and verify.',
    content: `<main>${body}</main>`,
  });
}

export function renderIndex(intro) {
  return (
    intro.trim() +
    '\n\n' +
    NAV.map(
      ({ group, items }) =>
        `## ${group}\n\n` +
        items
          .map(({ title, slug, summary }) => `- [${title}](https://myco.sh/${slug}.md) — ${summary}`)
          .join('\n'),
    ).join('\n\n') +
    '\n'
  );
}

export function renderPage({ slug, title, description, bodyHtml }) {
  const guides = NAV.flatMap((group) => group.items);
  const next = guides[guides.findIndex((item) => item.slug === slug) + 1] ?? guides[0];
  return layout({
    slug,
    title,
    description,
    content: `
<div class="wrap library">
  <aside class="rail" aria-label="Guide directory">
    <details><summary>Browse guides</summary>
    <input hidden type="search" id="search" placeholder="Find a guide…" aria-label="Filter guides">
    <div id="subjects">${directory(slug)}</div>
    <p hidden role="status">No matching guides.</p></details>
  </aside>
  <main class="prose">
    <div class="crumb"><a href="/#docs">2.0 docs</a> / <span>${escText(title)}</span></div>
    <article class="docs-prose">
${bodyHtml}
    </article>
    <div class="next"><a href="/${next.slug}">${escText(next.title)} →</a></div>
    <div class="sources"><a href="/${slug}.md">View raw Markdown ↗</a>
    <a href="${repo}/blob/main/docs/${slug}.md">View on GitHub ↗</a></div>
  </main>
</div>`,
  });
}
