import fs from 'node:fs';
import { readManifest } from '@goondocks/myco-shared/activity/manifest';
import { PLUGINS } from '@goondocks/myco-shared/activity/plugins';
import { terminalSafe } from '@goondocks/myco-shared/terminal-safe';

export const PLUGIN_HELP = `Usage: myco plugin check <manifest>

Check the manifest of a Myco plugin: whether Myco can use it, and if not, every fault and where it is.
A plugin teaches Myco what another tool's calls mean. See https://myco.sh/plugins.
`;

/** Says whether Myco can use a plugin's manifest, and what is wrong with it. It asks no Deployment. */
export function run([verb, file, ...rest]: string[]): boolean {
  if (verb !== 'check' || file === undefined || rest.length > 0) { process.stderr.write(PLUGIN_HELP); return false; }
  let text: string;
  try { text = fs.readFileSync(file, 'utf-8'); } catch (error) { process.stderr.write(`Could not read the manifest: ${(error as Error).message}\n`); return false; }
  const read = readManifest(text);
  if ('problems' in read) {
    process.stdout.write(['Myco can not use this manifest:', ...read.problems.map((problem) => `  ${terminalSafe(problem)}`), ''].join('\n'));
    return false;
  }
  const { id, name, recognise: { servers = [], commands = [] }, show } = read.plugin;
  const known = [...servers.map((server) => `the MCP server ${server}`), ...commands.map((command) => `the command ${command}`)].join(', ');
  const replaced = PLUGINS.some((plugin) => plugin.id === id) ? ` Myco comes with a plugin "${id}", which this one would replace.` : '';
  process.stdout.write(`Myco can use this manifest. It knows ${name} by ${known}, and has words for ${Object.keys(show?.actions ?? {}).length} actions.${replaced}\n`);
  return true;
}
