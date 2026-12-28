/**
 * How to resume a session, on its detail (`GET /api/projects/{p}/sessions/{s}` → `resume: { command, line } | null`).
 *
 * `command` is the capturing agent's manifest template with the session id filled in; `line` is what to paste: the
 * command after entering the session's folder, quoted for the shell that reads it, or the command alone where the
 * session recorded no folder. Everything here is pasted into a shell and came from the capturing member, so an agent
 * is only ever the catalogue's own key, an id must be a plain token and not a 1.4 minted one, and a folder with a
 * control character gets nothing.
 */
import { describe, expect, it } from 'bun:test';
import { resumeCommandFor } from '@myco-server-worker/core/resume-command.js';

const ID = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

describe('the resume command and line', () => {
  it('refuses an id carrying any shell metacharacter, one past 128 characters, and a 1.4 minted id', () => {
    for (const ch of [';', '&', '|', '`', '(', ')', '<', '>', "'", '"', ' ', '\n', '*', '$', '\\', '/']) {
      expect({ ch, resume: resumeCommandFor('codex', `abc${ch}def`, null) }).toEqual({ ch, resume: null });
    }
    expect(resumeCommandFor('codex', 'a'.repeat(128), null)).toEqual({ command: `codex resume ${'a'.repeat(128)}`, line: `codex resume ${'a'.repeat(128)}` });
    expect(resumeCommandFor('codex', 'a'.repeat(129), null)).toBeNull();
    expect(resumeCommandFor('codex', `sess_${'0123456789abcdef'.repeat(2)}`, null)).toBeNull();
    // A 1.4-shaped id that is not what 1.4 minted is an agent's own.
    expect(resumeCommandFor('codex', `sess_${'0123456789abcdef'.repeat(2)}0`, null)?.command).toBe(`codex resume sess_${'0123456789abcdef'.repeat(2)}0`);
  });

  it('quotes a POSIX folder so nothing in it runs', () => {
    expect(resumeCommandFor('codex', ID, "/fixture/it's here")!.line).toBe(`cd '/fixture/it'\\''s here' && codex resume ${ID}`);
    expect(resumeCommandFor('codex', ID, '/fixture/$(id)/`whoami`;rm -rf x')!.line).toBe(`cd '/fixture/$(id)/\`whoami\`;rm -rf x' && codex resume ${ID}`);
    expect(resumeCommandFor('codex', ID, '')!.line).toBe(`codex resume ${ID}`);
  });

  it('quotes a Windows folder for PowerShell, a drive or a share', () => {
    expect(resumeCommandFor('codex', ID, "C:\\Users\\chris\\it's repo")!.line).toBe(`Set-Location -LiteralPath 'C:\\Users\\chris\\it''s repo'; codex resume ${ID}`);
    expect(resumeCommandFor('codex', ID, 'D:/work/myco')!.line).toBe(`Set-Location -LiteralPath 'D:/work/myco'; codex resume ${ID}`);
    expect(resumeCommandFor('codex', ID, '\\\\host\\share\\repo')!.line).toBe(`Set-Location -LiteralPath '\\\\host\\share\\repo'; codex resume ${ID}`);
  });

  it('gives nothing for a folder carrying a control character', () => {
    for (const path of ['/fixture/a\nb', '/fixture/a\u0000b', '/fixture/a\u001bb', 'C:\\a\rb', '/fixture/a\u007fb']) {
      expect({ path, resume: resumeCommandFor('codex', ID, path) }).toEqual({ path, resume: null });
    }
  });
});
