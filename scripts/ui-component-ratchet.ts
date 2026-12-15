#!/usr/bin/env node
// @ts-nocheck
// The dashboard's component-only ratchet.
//
// Outside `ui/src/design/`, a page builds with the design system's components
// and tokens, not with raw controls, inline styles, colour literals or type
// under 12px. This script counts what still breaks that rule, per file and per
// kind, against the pinned baseline in
// `tests/meta/ui-component-only.baseline.json`. A count may only go down.
//
//   tsx scripts/ui-component-ratchet.ts          report the current counts against the baseline
//   tsx scripts/ui-component-ratchet.ts --write  pin the current counts, refusing any that grew
//   tsx scripts/ui-component-ratchet.ts --write --recount
//                                                  pin after the rules themselves change, when an unchanged
//                                                  file can count higher; the baseline diff shows every rise
//
// `tests/meta/ui-component-only.test.ts` holds the same rule in CI.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type Counts = Record<string, number>;
export type CountMap = Record<string, Counts>;


const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const UI_SRC: string = path.join(REPO, 'packages', 'myco-server', 'ui', 'src');
export const BASELINE_PATH: string = path.join(REPO, 'tests', 'meta', 'ui-component-only.baseline.json');

/** The root font size the dashboard's rem-based classes resolve against. */
const ROOT_PX = 14;
const FLOOR_PX = 12;

const COLOUR_PREFIX = '(?:text|bg|border(?:-[trblxy])?|ring(?:-offset)?|fill|stroke|from|via|to|outline|divide|decoration|accent|caret|placeholder|shadow)';

/** A padding, margin, gap, offset or translation with a bracketed length: `mt-[7px]`, `before:left-[-5px]`, `-translate-y-[1px]`. */
const ARBITRARY_SPACING = /(?<![\w-])-?(?:p[xytrblse]?|m[xytrblse]?|gap(?:-[xy])?|space-[xy]|top|left|right|bottom|start|end|inset(?:-[xy])?|translate-[xy])-\[[^\]\s]*\d(?:\.\d+)?(?:px|rem|em)[^\]\s]*\]/g;

/** A width or a grid template set in brackets rather than from the design's tokens: `w-[152px]`, `max-w-[960px]`, `grid-cols-[208px_1fr]`. */
const ARBITRARY_LAYOUT = /(?<![\w-])(?:min-w|max-w|w|grid-cols|grid-rows)-\[[^\]\s]+\]/g;
const ARBITRARY_DECORATION = /(?<![\w-])(?:underline-offset|decoration)-\[(?:-?\d|length:)[^\]\s]*\]/g;

/** The raw elements a page builds with a design component instead. */
const RAW_TAGS = ['button', 'input', 'select', 'textarea', 'table'];

/** CSS's named colours: a colour chosen by name is still a colour outside the tokens. */
const NAMED_COLOURS = 'aliceblue|antiquewhite|aqua|aquamarine|azure|beige|bisque|black|blanchedalmond|blue|blueviolet|brown|burlywood|cadetblue|chartreuse|chocolate|coral|cornflowerblue|cornsilk|crimson|cyan|darkblue|darkcyan|darkgoldenrod|darkgray|darkgreen|darkgrey|darkkhaki|darkmagenta|darkolivegreen|darkorange|darkorchid|darkred|darksalmon|darkseagreen|darkslateblue|darkslategray|darkslategrey|darkturquoise|darkviolet|deeppink|deepskyblue|dimgray|dimgrey|dodgerblue|firebrick|floralwhite|forestgreen|fuchsia|gainsboro|ghostwhite|gold|goldenrod|gray|green|greenyellow|grey|honeydew|hotpink|indianred|indigo|ivory|khaki|lavender|lavenderblush|lawngreen|lemonchiffon|lightblue|lightcoral|lightcyan|lightgoldenrodyellow|lightgray|lightgreen|lightgrey|lightpink|lightsalmon|lightseagreen|lightskyblue|lightslategray|lightslategrey|lightsteelblue|lightyellow|lime|limegreen|linen|magenta|maroon|mediumaquamarine|mediumblue|mediumorchid|mediumpurple|mediumseagreen|mediumslateblue|mediumspringgreen|mediumturquoise|mediumvioletred|midnightblue|mintcream|mistyrose|moccasin|navajowhite|navy|oldlace|olive|olivedrab|orange|orangered|orchid|palegoldenrod|palegreen|paleturquoise|palevioletred|papayawhip|peachpuff|peru|pink|plum|powderblue|purple|rebeccapurple|red|rosybrown|royalblue|saddlebrown|salmon|sandybrown|seagreen|seashell|sienna|silver|skyblue|slateblue|slategray|slategrey|snow|springgreen|steelblue|tan|teal|thistle|tomato|turquoise|violet|wheat|white|whitesmoke|yellow|yellowgreen';

/** Tailwind's default palette. It is switched off in tokens.css, so a class naming it paints nothing. */
const PALETTE = 'slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose';

const COLOUR_FUNCTION = '(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\\(';

/** A raw element, written as JSX, through `createElement`, or held in a variable or prop as its tag name. */
const rawTag = (tag: any) => (src: any) => matches(src, new RegExp(`<${tag}\\b`, 'g'))
  + matches(src, new RegExp(`createElement\\(\\s*['"\`]${tag}['"\`]`, 'g'))
  + matches(src, new RegExp(`(?<!\\b(?:type|role|variant|kind|mode|inputMode|name|key|id|size|data-[\\w-]+|aria-[\\w-]+)\\s*)(?:(?<![=!<>])=(?!=)|:|\\?|\\|\\||&&|\\breturn)\\s*\\{?\\s*['"\`]${tag}['"\`]`, 'g'));

/** Each kind of violation: its name, and how to count it in a source file. */
export const RULES: ReadonlyArray<{ kind: string; count: (src: string) => number }> = [
  ...RAW_TAGS.map((tag: any) => ({ kind: `raw-${tag}`, count: rawTag(tag) })),
  { kind: 'inline-style', count: (src: any) => matches(src, /\bstyle=\{/g) },
  {
    kind: 'colour-literal',
    count: (src: any) => matches(src, /(?<=[\s'"`(:,])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g)
      + matches(src, new RegExp(`\\b${COLOUR_FUNCTION}`, 'g'))
      + matches(src, new RegExp(`(?:\\b(?:color|background(?:-color)?|border(?:-[a-z]+)?-color|fill|stroke|outline-color)\\s*:\\s*|\\b(?:color|backgroundColor|borderColor|fill|stroke|outlineColor)\\s*:\\s*['"])(?:${NAMED_COLOURS})\\b`, 'gi')),
  },
  {
    kind: 'arbitrary-colour',
    count: (src: any) => matches(src, new RegExp(`\\b${COLOUR_PREFIX}-\\[[^\\]\\s]*(?:#[0-9a-fA-F]{3}|${COLOUR_FUNCTION}|color-mix|var\\(--)`, 'g'))
      + matches(src, new RegExp(`\\b${COLOUR_PREFIX}-\\[(?:${NAMED_COLOURS})\\]`, 'g')),
  },
  { kind: 'palette-colour', count: (src: any) => matches(src, new RegExp(`\\b${COLOUR_PREFIX}-(?:black|white|(?:${PALETTE})-\\d{2,3})\\b`, 'g')) },
  { kind: 'small-text', count: smallText },
  // Spacing set in pixels or rems instead of on the 4px scale (`p-s4`, `gap-s2`, `-left-s1`).
  { kind: 'arbitrary-spacing', count: (src: any) => matches(src, ARBITRARY_SPACING) },
  // Widths and grid templates set in brackets instead of from the design's tokens (`w-select`, `max-w-reference`, `grid-reading`).
  { kind: 'arbitrary-layout', count: (src: any) => matches(src, ARBITRARY_LAYOUT) },
  // An underline's offset or thickness set in brackets instead of on Tailwind's own steps (`underline-offset-3`, `decoration-2`).
  { kind: 'arbitrary-decoration', count: (src: any) => matches(src, ARBITRARY_DECORATION) },
  {
    kind: 'retired-import',
    count: (src: any) => matches(src, /from\s+['"][^'"]*components\/ui\/[^'"]+['"]/g)
      + matches(src, /\bimport\s*\(\s*['"`][^'"`]*components\/ui\//g)
      + matches(src, /^\s*import\s+['"][^'"]*components\/ui\//gm),
  },
];

function matches(src: any, re: any) {
  return (src.match(re) ?? []).length;
}

/** Type under 12px: `text-xs` (10.5px at the 14px root), arbitrary sizes, the mono eyebrow classes, and CSS font sizes. */
function smallText(src: any) {
  let n = matches(src, /\btext-xs\b/g) + matches(src, /\bmyco-eyebrow(?:-sm)?\b/g);
  for (const m of src.matchAll(/\btext-\[(\d+(?:\.\d+)?)(px|rem)\]/g)) {
    if (toPx(Number(m[1]), m[2]) < FLOOR_PX) n += 1;
  }
  for (const m of src.matchAll(/font-size:\s*(\d+(?:\.\d+)?)(px|rem)\b/g)) {
    if (toPx(Number(m[1]), m[2]) < FLOOR_PX) n += 1;
  }
  return n;
}

function toPx(value: any, unit: any) {
  return unit === 'rem' ? value * ROOT_PX : value;
}

/** The violations in one source text, by kind; kinds with none are left out. */
export function countSource(src: string): Counts {
  const out = {};
  for (const rule of RULES) {
    const n = rule.count(src);
    if (n > 0) out[rule.kind] = n;
  }
  return out;
}

/** Every source file under `root` outside its `design/` folder, as paths relative to `root`. */
export function sourceFiles(root: string): string[] {
  const out: any[] = [];
  const walk = (dir: any) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (rel === 'design') continue;
        walk(full);
      } else if (/\.(tsx?|css)$/.test(entry.name)) {
        out.push(rel);
      }
    }
  };
  walk(root);
  return out.sort();
}

/** The violations of every file under `root` that has any, by file then kind. */
export function countTree(root: string = UI_SRC): CountMap {
  const out = {};
  for (const rel of sourceFiles(root)) {
    const counts = countSource(fs.readFileSync(path.join(root, rel), 'utf8'));
    if (Object.keys(counts).length > 0) out[rel] = counts;
  }
  return out;
}

export function readBaseline(): CountMap {
  return JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
}

/**
 * Where the current counts part from the baseline: a count that grew (or a
 * file new to the list), and a count that fell without the baseline following
 * it down. Both must be empty.
 */
export function compare(current: CountMap, baseline: CountMap): { grew: string[]; stale: string[] } {
  const grew: any[] = [];
  const stale: any[] = [];
  for (const file of new Set([...Object.keys(current), ...Object.keys(baseline)])) {
    const now = current[file] ?? {};
    const pinned = baseline[file] ?? {};
    for (const kind of new Set([...Object.keys(now), ...Object.keys(pinned)])) {
      const a = now[kind] ?? 0;
      const b = pinned[kind] ?? 0;
      if (a > b) grew.push(`${file}: ${kind} ${b} → ${a}`);
      else if (a < b) stale.push(`${file}: ${kind} ${b} → ${a}`);
    }
  }
  return { grew: grew.sort(), stale: stale.sort() };
}

/** Totals by kind across a count map. */
export function totals(counts: CountMap): Counts {
  const out = {};
  for (const perFile of Object.values(counts)) {
    for (const [kind, n] of Object.entries(perFile)) out[kind] = (out[kind] ?? 0) + n;
  }
  return out;
}

function main() {
  const current = countTree();
  const write = process.argv.includes('--write');
  const baseline = fs.existsSync(BASELINE_PATH) ? readBaseline() : null;
  const { grew, stale } = baseline ? compare(current, baseline) : { grew: [], stale: [] };
  if (grew.length > 0 && !(write && process.argv.includes('--recount'))) {
    console.error('Counts grew past the baseline; build these with the design system instead:');
    for (const line of grew) console.error(`  ${line}`);
    process.exitCode = 1;
    return;
  }
  if (write) {
    const sorted = Object.fromEntries(Object.keys(current).sort().map((file: any) => [file, current[file]]));
    fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(sorted, null, 2)}\n`);
    console.log(`Pinned ${Object.keys(sorted).length} files: ${JSON.stringify(totals(sorted))}`);
    return;
  }
  if (stale.length > 0) {
    console.log('Counts fell; pin them with --write:');
    for (const line of stale) console.log(`  ${line}`);
  }
  console.log(`Current: ${JSON.stringify(totals(current))}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
