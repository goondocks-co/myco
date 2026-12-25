import { layout } from './template.mjs';

export function render404() {
  return layout({
    missing: true,
    title: 'Page not found',
    description: 'Find the Myco guide you need.',
    content:
      '<main class="wrap missing"><div class="eyebrow">404</div><h1>Page not found.</h1><div class="actions"><a class="btn" href="/#docs">Browse docs</a><a href="/">Myco home ↗</a></div></main>',
  });
}
