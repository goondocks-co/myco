/**
 * ensureManagedSkills + global skill sourcing.
 *
 * Global skill links must resolve to the managed `<mycoHome>/skills` dir, seeded
 * from the binary-embedded bundle — a stable target that survives a checkout
 * deletion and self-heals on the detection tick. The managed daemon binary has
 * no `skills/` under its own root, so sourcing from packageRoot was a silent
 * no-op for native/curl installs.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureManagedSkills } from '@myco/symbionts/managed-skills.js';
import { managedSkillsDir } from '@myco/install/managed-binary.js';
import { BUNDLED_SKILLS } from '@myco/symbionts/skills.generated.js';

describe('ensureManagedSkills', () => {
  let tmpHome: string;
  let mycoHome: string;
  let prevHome: string | undefined;
  let prevMycoHome: string | undefined;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-managed-skills-'));
    mycoHome = path.join(tmpHome, '.myco');
    prevHome = process.env.HOME;
    prevMycoHome = process.env.MYCO_HOME;
    process.env.HOME = tmpHome;
    process.env.MYCO_HOME = mycoHome;
  });
  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevMycoHome === undefined) delete process.env.MYCO_HOME; else process.env.MYCO_HOME = prevMycoHome;
  });

  it('prunes a stale skill dir, a stale file, and a stray top-level non-dir entry', () => {
    ensureManagedSkills(mycoHome);
    const skillsDir = managedSkillsDir(mycoHome);
    // Simulate drift: a removed skill dir, a removed reference file, and a stray
    // top-level file/symlink left by a prior version (the A3 non-directory case).
    const staleSkill = path.join(skillsDir, 'retired-skill');
    fs.mkdirSync(staleSkill, { recursive: true });
    fs.writeFileSync(path.join(staleSkill, 'SKILL.md'), 'stale\n', 'utf-8');
    const keptSkill = Object.keys(BUNDLED_SKILLS)[0];
    const staleFile = path.join(skillsDir, keptSkill, 'references', 'gone.md');
    fs.mkdirSync(path.dirname(staleFile), { recursive: true });
    fs.writeFileSync(staleFile, 'stale\n', 'utf-8');
    const strayTopFile = path.join(skillsDir, 'README');
    fs.writeFileSync(strayTopFile, 'stray\n', 'utf-8');

    ensureManagedSkills(mycoHome);

    expect(fs.existsSync(staleSkill)).toBe(false);
    expect(fs.existsSync(staleFile)).toBe(false);
    expect(fs.existsSync(strayTopFile)).toBe(false);
    // The kept skill's real files survive.
    expect(fs.existsSync(path.join(skillsDir, keptSkill, 'SKILL.md'))).toBe(true);
  });
});
