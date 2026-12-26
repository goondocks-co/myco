import type { SymbiontAdapter } from './adapter.js';
import { claudeCodeAdapter } from './claude-code.js';
import { cursorAdapter, grokBuildAdapter } from './cursor.js';
import { codexAdapter } from './codex.js';
import { antigravityAdapter } from './antigravity.js';
import { windsurfAdapter } from './windsurf.js';
import { copilotAdapter } from './copilot.js';

/** All known symbiont adapters. */
const ALL_ADAPTERS: SymbiontAdapter[] = [
  claudeCodeAdapter,
  cursorAdapter,
  grokBuildAdapter,
  codexAdapter,
  antigravityAdapter,
  windsurfAdapter,
  copilotAdapter,
];

export class SymbiontRegistry {
  private adapters: SymbiontAdapter[];

  constructor(additionalAdapters: SymbiontAdapter[] = []) {
    this.adapters = [...ALL_ADAPTERS, ...additionalAdapters];
  }

  /** Get a specific adapter by name */
  getAdapter(name: string): SymbiontAdapter | undefined {
    return this.adapters.find((a) => a.name === name);
  }
}
