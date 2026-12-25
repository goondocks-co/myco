import fs from 'node:fs';
import path from 'node:path';
import type { CommandResult, ServiceRunner } from '@myco/server/service.js';

export interface RecordingPlatform {
  runner: ServiceRunner;
  commands: string[];
  enabled: Set<string>;
  loaded: Set<string>;
  running: Set<string>;
  dies: Set<string>;
  starts: string[];
}

export function recordingPlatform(): RecordingPlatform {
  const xml = new Map<string, Uint8Array>();
  const commands: string[] = [];
  const enabled = new Set<string>();
  const loaded = new Set<string>();
  const running = new Set<string>();
  const dies = new Set<string>();
  const starts: string[] = [];
  const nameOf = (arg: string): string => path.basename(arg).replace(/\.(plist|service)$/, '');
  const start = (name: string): void => { starts.push(name); if (!dies.has(name)) running.add(name); };
  const drop = (name: string): void => { loaded.delete(name); running.delete(name); xml.delete(name); };
  const runner: ServiceRunner = (command, args): CommandResult => {
    const line = [command, ...args].join(' ');
    commands.push(line);
    const name = nameOf(args.at(-1) ?? '');
    if (args[0] === 'service-run' && args[1] === '--check') return { status: 0, stdout: 'service-run' };
    if (line.startsWith('systemctl --user show') && args.includes('--property=MainPID')) {
      return { status: 0, stdout: running.has(nameOf(args[2]!)) ? '4242' : '0' };
    }
    if (line.startsWith('launchctl load -w') || line.startsWith('systemctl --user enable')) enabled.add(name);
    if (line.startsWith('launchctl unload -w') || line.startsWith('systemctl --user disable')) enabled.delete(name);
    if (line.startsWith('launchctl load')) { loaded.add(name); start(name); }
    else if (line.startsWith('launchctl unload') || line.startsWith('launchctl remove')) drop(name);
    else if (line.startsWith('launchctl print')) return { status: loaded.has(name) ? 0 : 113 };
    else if (line.startsWith('launchctl list')) {
      return loaded.has(name) ? { status: 0, stdout: running.has(name) ? `{\n\t"PID" = 4242;\n\t"Label" = "${name}";\n};` : `{\n\t"Label" = "${name}";\n};` } : { status: 113 };
    } else if (line.startsWith('systemctl --user enable')) loaded.add(name);
    else if (line.startsWith('systemctl --user restart')) start(name);
    else if (line.startsWith('systemctl --user disable')) drop(name);
    else if (line.startsWith('systemctl --user stop')) running.delete(name);
    else if (line.startsWith('systemctl --user show') && args.includes('--property=LoadState,Environment')) return { status: 0, stdout: `LoadState=${loaded.has(args[2]!.replace(/\.service$/, '')) ? 'loaded' : 'not-found'}\nEnvironment=` };
    else if (line.startsWith('systemctl --user is-enabled')) return { status: loaded.has(name) ? 0 : 1 };
    else if (line.startsWith('systemctl --user is-active')) return { status: running.has(name) ? 0 : 3 };
    else if (line.startsWith('schtasks /Create')) {
      const task = args[args.indexOf('/TN') + 1]!;
      xml.set(task, fs.readFileSync(args[args.indexOf('/XML') + 1]!));
      enabled.add(task);
      loaded.add(task);
    }
    else if (line.startsWith('schtasks /End')) running.delete(args[args.indexOf('/TN') + 1]!);
    else if (line.startsWith('schtasks /Change')) enabled[args.includes('/DISABLE') ? 'delete' : 'add'](args[args.indexOf('/TN') + 1]!);
    else if (line.startsWith('schtasks /Run') && !enabled.has(args[args.indexOf('/TN') + 1]!)) return { status: 1, stderr: 'disabled' };
    else if (line.startsWith('schtasks /Run')) start(args[args.indexOf('/TN') + 1]!);
    else if (line.startsWith('schtasks /Delete')) {
      const task = args[args.indexOf('/TN') + 1]!;
      enabled.delete(task);
      drop(task);
    }
    else if (line.startsWith('schtasks /Query') && args.includes('/XML')) return { stdoutBytes: xml.get(args[args.indexOf('/TN') + 1]!), status: loaded.has(args[args.indexOf('/TN') + 1]!) ? 0 : 1 };
    else if (line.startsWith('schtasks /Query')) return { status: loaded.has(args[args.indexOf('/TN') + 1]!) ? 0 : 1 };
    else if (line.startsWith('powershell.exe')) {
      const task = /GetTask\('([^']+)'\)/.exec(line)?.[1] ?? '';
      return { status: 0, stdout: !loaded.has(task) ? 'absent' : running.has(task) ? '4' : '3' };
    }
    return { status: 0 };
  };
  return { runner, commands, enabled, loaded, running, dies, starts };
}
