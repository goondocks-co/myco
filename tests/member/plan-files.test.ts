/**
 * The member's plan-file channel: which tool calls count as a plan write, how a
 * path is keyed, and what the capture and the Stop backstop send.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planKeyForPath, type EnvelopeContext } from '@myco/member/envelope.js';
import { isInPlanDirectory, planFileCapture, planWritePath, readPlanFile } from '@myco/member/plan-files.js';
import { emptySessionState } from '@myco/member/session-state.js';
import { sha256Text } from '@myco/member/text.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-plan-files-'));
const ctx = (): EnvelopeContext => ({ agent: 'claude-code', sessionId: 'sess_1', version: '2.0.0-test', stage: (bytes: Buffer, mediaType: string) => ({ sha256: sha256Text(bytes.toString('utf-8')), mediaType, size: bytes.byteLength, path: '/dev/null' }) }) as unknown as EnvelopeContext;

describe('plan write classification', () => {
  it('matches a write tool into a manifest plan directory on a directory boundary, with a plan extension, under any runtime\'s casing', () => {
    expect(planWritePath('claude-code', 'Write', { file_path: '.claude/plans/a.md' }, root)).toBe(path.join(root, '.claude/plans/a.md'));
    expect(planWritePath('claude-code', 'Edit', { file_path: path.join(root, '.claude/plans/deep/b.md') }, root)).toBe(path.join(root, '.claude/plans/deep/b.md'));
    expect(planWritePath('claude-code', 'Write', { file_path: path.join(os.homedir(), '.claude/plans/home.md') }, root)).toBe(path.join(os.homedir(), '.claude/plans/home.md'));
    expect(planWritePath('opencode', 'write', { filePath: '.opencode/plans/c.md' }, root)).toBe(path.join(root, '.opencode/plans/c.md'));
    expect(planWritePath('claude-code', 'Write', { file_path: '.claude/plans-extra/a.md' }, root)).toBeNull();
    expect(planWritePath('claude-code', 'Write', { file_path: '.claude/plans/a.txt' }, root)).toBeNull();
    expect(planWritePath('claude-code', 'Read', { file_path: '.claude/plans/a.md' }, root)).toBeNull();
    expect(planWritePath('claude-code', 'Write', { file_path: 'src/a.md' }, root)).toBeNull();
    expect(planWritePath('claude-code', 'Write', {}, root)).toBeNull();
    expect(planWritePath('claude-code', undefined, { file_path: '.claude/plans/a.md' }, root)).toBeNull();
    expect(planWritePath('codex', 'Write', { file_path: '.claude/plans/a.md' }, root)).toBeNull();
    expect(isInPlanDirectory('/x/plans', ['/x/plans'], root)).toBe(true);
  });
});

describe('plan file capture', () => {
  const file = path.join(root, '.claude/plans/p.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });

  it('reads the file once per content, keys it by its normalized path, names the prompt, and carries no status', () => {
    fs.writeFileSync(file, '# The plan\n\n- [ ] one\n');
    const state = { ...emptySessionState(), promptId: 'prompt-1' };
    const first = planFileCapture(ctx(), state, 'proj_1', root, file, state.promptId);
    expect(first.events).toHaveLength(1);
    const payload = first.events[0]!.envelope.payload as Record<string, unknown>;
    expect([payload.planKey, payload.title, payload.originPath, payload.promptId, payload.status, payload.content]).toEqual([planKeyForPath('proj_1', '.claude/plans/p.md'), 'The plan', '.claude/plans/p.md', 'prompt-1', undefined, '# The plan\n\n- [ ] one\n']);
    first.record(state);
    expect(state.planPaths).toEqual({ '.claude/plans/p.md': { planKey: planKeyForPath('proj_1', '.claude/plans/p.md'), hash: sha256Text('# The plan\n\n- [ ] one\n') } });
    expect(planFileCapture(ctx(), state, 'proj_1', root, file).events).toEqual([]);
    // New content under a captured path keeps the key and names no prompt: the plan belongs to the turn that produced it.
    fs.writeFileSync(file, '# The plan\n\n- [x] one\n');
    const again = planFileCapture(ctx(), { ...state, promptId: 'prompt-9' }, 'proj_1', root, file, 'prompt-9');
    const againPayload = again.events[0]!.envelope.payload as Record<string, unknown>;
    expect([againPayload.planKey, againPayload.promptId]).toEqual([payload.planKey, undefined]);
    expect(readPlanFile(path.join(root, 'missing.md'))).toBeNull();
    expect(readPlanFile(root)).toBeNull();
  });
});

describe('the plan folders a machine adds (#1393)', () => {
  it('captures a write into a folder this machine names, beside each agent\'s own, and for an agent that names none', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-machine-plans-'));
    const machine = ['docs/plans', '~/notes/plans', path.join(root, 'abs-plans')];
    // Relative to the project, `~/`, and absolute, each honoured.
    expect(planWritePath('claude-code', 'Write', { file_path: 'docs/plans/a.md' }, root, machine)).toBe(path.join(root, 'docs/plans/a.md'));
    expect(planWritePath('claude-code', 'Write', { file_path: path.join(os.homedir(), 'notes/plans/b.md') }, root, machine)).toBe(path.join(os.homedir(), 'notes/plans/b.md'));
    expect(planWritePath('claude-code', 'Write', { file_path: path.join(root, 'abs-plans/c.md') }, root, machine)).toBe(path.join(root, 'abs-plans/c.md'));
    // The agent's own folder still counts: the machine's are added, never put in its place.
    expect(planWritePath('claude-code', 'Write', { file_path: '.claude/plans/d.md' }, root, machine)).toBe(path.join(root, '.claude/plans/d.md'));
    // An agent whose manifest names no plan folder still captures into the machine's.
    expect(planWritePath('codex', 'Write', { file_path: 'docs/plans/e.md' }, root)).toBeNull();
    expect(planWritePath('codex', 'Write', { file_path: 'docs/plans/e.md' }, root, machine)).toBe(path.join(root, 'docs/plans/e.md'));
    expect(planWritePath('claude-code', 'Write', { file_path: 'docs/other/f.md' }, root, machine)).toBeNull();
  });
});
