import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

describe('the gate is the one place signed-out is decided', () => {
  const UI = fileURLToPath(new URL('../../packages/myco-server/ui/src/', import.meta.url));
  it('App mounts its routes inside the gate', () => {
    const app = readFileSync(`${UI}App.tsx`, 'utf8');
    // The route table is rendered by one element, and that element is the gate's only child.
    expect(app).toMatch(/<AuthGate>\s*<Pages \/>\s*<\/AuthGate>/);
    expect(app).toMatch(/function Pages\(\) \{\s*return useRoutes\(ROUTES\);\s*\}/);
    // The table is the one the ledger reads: App defines none of its own.
    expect(app).toMatch(/^import \{ ROUTES \} from '\.\/routes\/table';$/m);
    expect(app).not.toMatch(/\bconst ROUTES\b|path:/);
  });
  it('only the gate renders the sign-in page', () => {
    const importers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of require('node:fs').readdirSync(dir, { withFileTypes: true }) as { name: string; isDirectory(): boolean }[]) {
        const full = `${dir}${entry.name}`;
        if (entry.isDirectory()) walk(`${full}/`);
        else if (/\.tsx?$/.test(entry.name) && /from '[^']*\/pages\/SignedOut'/.test(readFileSync(full, 'utf8'))) importers.push(full.slice(UI.length));
      }
    };
    walk(UI);
    expect(importers).toEqual(['components/auth-gate.tsx']);
  });
  it('the shell decides nothing about being signed out', () => {
    const layout = readFileSync(`${UI}routes/Shell.tsx`, 'utf8');
    expect({ signedOutError: /SignedOutError/.test(layout), signIn: /sign in/i.test(layout) }).toEqual({ signedOutError: false, signIn: false });
  });
});
