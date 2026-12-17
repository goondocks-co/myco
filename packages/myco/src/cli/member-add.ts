import { declaredCredentialSource, withoutCredentialFlag } from '../mcp/deployment-upstream.js';
import { openDeploymentRequests, type MemberVerbDeps } from './deployment-reader.js';

const ADD_HELP = 'Usage: myco member add [--credential registry|env] [--server <url>] [--member <member-id> --project <project-id>]';

/** Adds one person to one project, or lists whom and what there is to name. */
export async function runAdd(args: readonly string[], deps: MemberVerbDeps = {}): Promise<boolean> {
  const out = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const fail = (reason: string): false => { err(`myco member add: ${reason}`); return false; };
  let source;
  try { source = declaredCredentialSource(args) ?? 'registry'; }
  catch { return fail('pass --credential registry|env'); }
  const operands = withoutCredentialFlag(args);
  const named: { [option: string]: string | undefined } = { '--member': undefined, '--project': undefined, '--server': undefined };
  for (let i = 0; i < operands.length; i += 2) {
    const option = operands[i]!, value = operands[i + 1];
    if (!Object.hasOwn(named, option) || value === undefined || value.trim() === '' || value.startsWith('--')) return fail(ADD_HELP);
    named[option] = value;
  }
  const { '--member': memberId, '--project': projectId, '--server': server } = named;
  if ((memberId === undefined) !== (projectId === undefined)) return fail('pass --member and --project together; run it with neither to list both');
  const opened = await openDeploymentRequests(source, deps, server);
  if (!opened.ok) return fail(opened.error.message);
  const { get, post, put } = opened.value;
  if (memberId !== undefined && projectId !== undefined) {
    const added = await put(`/members/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(memberId)}`, {});
    if (!added.ok) return fail(added.error.code === 'unavailable' ? 'the Deployment could not answer just now; run it again' : added.error.message);
    out(JSON.stringify(added.value.membership, null, 2));
    return true;
  }
  const people = await get('/members/roles');
  if (!people.ok) return fail(people.error.message);
  const projects = await post('/members/projects/list', {});
  if (!projects.ok) return fail(projects.error.message);
  out(JSON.stringify({ members: people.value.members, projects: projects.value.projects }, null, 2));
  return true;
}
