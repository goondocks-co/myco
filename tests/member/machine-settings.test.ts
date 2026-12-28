/**
 * The settings a Deployment holds for this machine, as the machine caches them (#1393): one file per Deployment,
 * beside its membership, never read as a membership, and never cleared by an answer that carries none.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import { cacheMachineSettings, machinePlanDirs, machinePromptFileRoots, beginMachineSettingsRequest, machineSettingsHeaders } from '@myco/member/machine-settings.js';
import { MACHINE_SETTINGS_FEATURE, MACHINE_SETTINGS_REVISION_HEADER } from '@goondocks/myco-shared/member-protocol';
import { listDeploymentMemberships, machineSettingsPath } from '@myco/member/registry.js';
import { tempMycoHome } from './helpers/server.js';

const revision = (counter: number) => `m${counter}-${'a'.repeat(64)}`;

describe('the machine settings cache', () => {
  it('keeps one file per Deployment, each untouched by the other, and none read as a membership', () => {
    const home = tempMycoHome();
    expect(cacheMachineSettings('https://one.example', { leaves: { 'capture.plan_dirs': ['a/plans'] } }, home)).toBe(true);
    expect(cacheMachineSettings('https://two.example/', { leaves: { 'capture.plan_dirs': ['~/b'] } }, home)).toBe(true);
    expect({ one: machinePlanDirs('https://one.example', home), two: machinePlanDirs('https://two.example', home) }).toEqual({ one: ['a/plans'], two: ['~/b'] });
    expect(listDeploymentMemberships(home)).toEqual([]);
    expect((fs.statSync(machineSettingsPath('https://one.example', home)).mode & 0o777).toString(8)).toBe('600');
  });

  it('keeps the newest requested settings when responses race, while accepting a later restored revision', () => {
    const home = tempMycoHome();
    const server = 'https://one.example';
    const earlier = beginMachineSettingsRequest(server, home);
    const later = beginMachineSettingsRequest(server, home);
    const block = (revision: string, folder: string) => ({ feature: MACHINE_SETTINGS_FEATURE, revision, leaves: { 'capture.plan_dirs': [folder] } });
    expect(cacheMachineSettings(server, block(revision(2), 'new/plans'), home, later)).toBe(true);
    expect(cacheMachineSettings(server, block(revision(1), 'old/plans'), home, earlier)).toBe(false);
    expect(machinePlanDirs(server, home)).toEqual(['new/plans']);
    expect(machineSettingsHeaders(server, home)[MACHINE_SETTINGS_REVISION_HEADER]).toBe(revision(2));
    expect(cacheMachineSettings(server, block(revision(0), 'restored/plans'), home, beginMachineSettingsRequest(server, home))).toBe(true);
    expect(machinePlanDirs(server, home)).toEqual(['restored/plans']);
  });

  it('reads no folder the Deployment would refuse, whatever the file holds', () => {
    const home = tempMycoHome();
    cacheMachineSettings('https://one.example', { leaves: { 'capture.plan_dirs': ['/', '~', '~/', '.', '../up', 'docs/plans', '~/notes'] } }, home);
    expect(machinePlanDirs('https://one.example', home)).toEqual(['docs/plans', '~/notes']);
    cacheMachineSettings('https://one.example', { leaves: { 'capture.prompt_file_roots': ['/', '~', '~/', '/Users/example', '~/../tasks', '~/tasks'] } }, home);
    expect(machinePromptFileRoots('https://one.example', home)).toEqual(['~/tasks']);
  });
});
