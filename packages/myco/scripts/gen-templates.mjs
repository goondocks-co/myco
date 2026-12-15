// Codegen: packages/myco/src/symbionts/templates.generated.ts
//
// Embeds every file under src/symbionts/templates/ as a string keyed by its
// relative path. The installer's `readTemplateFile(relPath)` prefers this
// bundled map over the filesystem lookup — needed because the Bun-compiled
// binary can't fs.readFileSync paths that live inside the /$bunfs/ virtual
// filesystem. In dev mode (tsx / bun run) the bundled map is still correct
// because it's regenerated as part of `npm run codegen`.
//
// Run manually: npx tsx packages/myco/scripts/gen-templates.mjs
// Check sync (CI / test guard): node packages/myco/scripts/gen-templates.mjs --check
// Wired into `npm run codegen`.

import path from 'node:path';
import { tsImport } from 'tsx/esm/api';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { walk, readTextFile, emitBundle } from './codegen-bundle.mjs';

const { MEMBER_TRANSCRIPT_RETENTION_MS } = await tsImport('../src/member/constants.ts', import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const TEMPLATES_DIR = path.resolve(PKG_ROOT, 'src/symbionts/templates');
const OUTPUT = path.resolve(PKG_ROOT, 'src/symbionts/templates.generated.ts');

/** Inline the member's raw-capture capability into standalone plugin hosts. */
function syncCaptureStore() {
  const file = path.join(TEMPLATES_DIR, '_shared/plugin-helpers.ts.snippet');
  const source = readTextFile(file);
  const inline = file => readTextFile(path.join(PKG_ROOT, file))
    .replace(/^import .*;\n/gm, '').replace(/^export /gm, '').replace(/\bfs\b/g, 'nodeFs').trim();
  const capability = [
    'const captureMask = (() => {',
    inline('../myco-shared/src/secret-shapes.ts'),
    inline('src/member/capture-credentials.ts'),
    'return captureMask;',
    '})();',
    `const MEMBER_TRANSCRIPT_RETENTION_MS = ${MEMBER_TRANSCRIPT_RETENTION_MS};`,
    inline('src/member/plugin-capture-store.ts'),
  ].join('\n');
  const startMarker = '// <myco:capture-store>';
  const endMarker = '// </myco:capture-store>';
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  if (start < 0 || end < start) throw new Error('Missing capture-store markers');
  const rendered = source.slice(0, start + startMarker.length) + `\n${capability}\n` + source.slice(end);
  if (source === rendered) return;
  if (process.argv.includes('--check')) throw new Error('Stale capture store; run npm run codegen');
  fs.writeFileSync(file, rendered, 'utf-8');
}

function syncProjectPinTrust() {
  const shared = readTextFile(path.join(PKG_ROOT, 'scripts/project-pin-trust.mjs'));
  const esm = shared.replace(/^export /gm, '');
  for (const [file, body] of [
    [path.join(TEMPLATES_DIR, '_shared/plugin-helpers.ts.snippet'), esm],
  ]) {
    const source = readTextFile(file);
    const start = '// <myco:project-pin-trust>';
    const end = '// </myco:project-pin-trust>';
    const block = `${start}\n${body.trim()}\n${end}`;
    const updated = source.includes(start)
      ? source.slice(0, source.indexOf(start)) + block + source.slice(source.indexOf(end) + end.length)
      : source + `\n${block}\n`;
    if (source === updated) continue;
    if (process.argv.includes('--check')) throw new Error(`Stale project pin trust in ${file}`);
    fs.writeFileSync(file, updated);
  }
}

/** Keep every native plugin's inline helper block equal to the shared source. */
function syncSharedPluginHelpers() {
  const snippet = readTextFile(path.join(TEMPLATES_DIR, '_shared/plugin-helpers.ts.snippet')).trim();
  const startMarker = '// <myco:shared-helpers>';
  const endMarker = '// </myco:shared-helpers>';
  for (const file of walk(TEMPLATES_DIR).filter((file) => path.basename(file) === 'plugin.ts')) {
    const source = readTextFile(file);
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker, start);
    if (start < 0 || end < start) throw new Error(`Missing shared helper markers in ${file}`);
    const rendered = source.slice(0, start + startMarker.length) + `\n${snippet}\n` + source.slice(end);
    if (source === rendered) continue;
    if (process.argv.includes('--check')) throw new Error(`Stale shared helper block in ${file}; run npm run codegen`);
    fs.writeFileSync(file, rendered, 'utf-8');
  }
}

/**
 * Build the templates.generated.ts content in memory. Both the write mode and
 * the --check guard call this so the committed bundle and the freshly-generated
 * bundle are compared byte-for-byte against one source of truth. Templates are
 * serialized FLAT: `Record<relPath, content>`.
 */
function buildBundle() {
  const files = walk(TEMPLATES_DIR).sort();
  const entries = files.map((abs) => {
    const rel = path.relative(TEMPLATES_DIR, abs).split(path.sep).join('/');
    const body = readTextFile(abs);
    return [rel, body];
  });

  const serialized = entries
    .map(([rel, body]) => `  ${JSON.stringify(rel)}: ${JSON.stringify(body)},`)
    .join('\n');

  const content = `// AUTO-GENERATED by scripts/gen-templates.mjs — DO NOT EDIT.
// Regenerate via \`npm run codegen\`.

export const BUNDLED_TEMPLATES: Readonly<Record<string, string>> = {
${serialized}
};
`;

  return { content, count: entries.length };
}

syncCaptureStore();
syncProjectPinTrust();
syncSharedPluginHelpers();
const { content, count } = buildBundle();
emitBundle({
  outputPath: OUTPUT,
  pkgRoot: PKG_ROOT,
  content,
  count: `${count} files`,
  label: 'gen-templates',
  checkMode: process.argv.includes('--check'),
});
