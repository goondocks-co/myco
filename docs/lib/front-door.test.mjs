import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { renderHome, renderIndex } from './template.mjs';
import { allSlugs } from './nav.mjs';
import { renderMarkdown } from './render.mjs';
import { rewriteHtmlLinks } from './links.mjs';

const homepage = renderHome(fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8'));
const llms = renderIndex(fs.readFileSync(new URL('../llms.txt', import.meta.url), 'utf8'));

void test('homepage links, guide cards and media resolve to published content', () => {
  const slugs = allSlugs();
  const ids = new Set([...homepage.matchAll(/id="([^"]+)"/g)].map((match) => match[1]));
  const links = [...homepage.matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
  for (const [, src] of homepage.matchAll(/src="(\/assets\/[^"]+)"/g)) {
    assert.ok(fs.statSync(new URL('..' + src, import.meta.url)).size > 0, `empty media: ${src}`);
  }
  for (const href of links.filter((href) => href.startsWith('/') || href.startsWith('#'))) {
    const [page, anchor] = href.split('#');
    if (page && page !== '/' && !page.includes('.'))
      assert.ok(slugs.includes(page.slice(1)), `published target: ${href}`);
    else if (anchor) assert.ok(ids.has(anchor), `homepage section: ${href}`);
  }
  for (const slug of slugs) assert.equal(links.includes(`/${slug}`), slug !== 'upgrade', `guide card: ${slug}`);
  const paths = homepage.match(/<div class="paths">([\s\S]*?)<\/div>/)[1];
  assert.deepEqual([...paths.matchAll(/href="([^"]+)"/g)].map((m) => m[1]), [
    '/quickstart', '/self-hosting', '/external-agents',
  ]);
});

void test('the LLM index covers every published guide', () => {
  assert.match(homepage, /rel="alternate" type="text\/plain" href="https:\/\/myco\.sh\/llms\.txt"/);
  const indexed = [...llms.matchAll(/https:\/\/myco\.sh\/([^)\s]+)\.md(?:#[^)]*)?/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(indexed.sort(), allSlugs().sort());
});

void test('the homepage identifies the site and allows large search previews', () => {
  const [, data] = homepage.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  const website = JSON.parse(data)['@graph'].find((item) => item['@type'] === 'WebSite');
  assert.equal(website.name, 'Myco');
  assert.equal(website.url, 'https://myco.sh/');
  assert.match(homepage, /max-image-preview:large/);
});

void test('the installer migration anchor survives rendering', async () => {
  const upgrade = fs.readFileSync(new URL('../upgrade.md', import.meta.url), 'utf8');
  assert.match(
    await renderMarkdown(upgrade),
    /id="upgrading-from-myco-14"><\/a>(?:<\/p>)?\s*<h2[^>]*>Moving from Myco 1\.4<\/h2>/,
  );
});

void test('All guide links reach rendered anchors', async () => {
  const pages = new Map(
    await Promise.all(
      allSlugs().map(async (slug) => {
        const source = fs.readFileSync(new URL(`../${slug}.md`, import.meta.url), 'utf8');
        return [slug, rewriteHtmlLinks(await renderMarkdown(source), slug)];
      }),
    ),
  );
  pages.set('', homepage);
  for (const slug of pages.keys()) {
    for (const [, href] of pages.get(slug).matchAll(/href="([^"]+)"/g)) {
      if (!href.startsWith('/') && !href.startsWith('#')) continue;
      const [page, anchor] = href.split('#');
      if (!anchor) continue;
      const target = pages.get(page ? page.slice(1) : slug);
      assert.ok(target, `${slug}: published target ${href}`);
      assert.ok(
        [...target.matchAll(/id="([^"]+)"/g)].some(([, id]) => id === anchor),
        `${slug}: anchor ${href}`,
      );
    }
  }
});
