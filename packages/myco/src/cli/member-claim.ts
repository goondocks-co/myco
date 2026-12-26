import { count } from '@goondocks/myco-shared/count-words';
import { readDeploymentMembership } from '../member/registry.js';
import { claimUntold } from '../member/waiting-members.js';

/** `myco member claim`: the person signed in says that the sessions kept for a server whose member cannot be told are theirs. */
export function runClaim(args: readonly string[], mycoHome: string, deps: { stdout?: (line: string) => void; stderr?: (line: string) => void } = {}): boolean {
  const out = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const fail = (line: string): false => { (deps.stderr ?? ((text: string) => process.stderr.write(`${text}\n`)))(`myco member claim: ${line}`); return false; };
  const [flag, serverUrl] = args;
  if (args.length !== 2 || flag !== '--server' || !serverUrl) return fail('usage: myco member claim --server <url>');
  const memberId = readDeploymentMembership(serverUrl, mycoHome)?.memberId;
  if (memberId === undefined) return fail(`sign in first, so Myco knows who you are: run \`myco login ${serverUrl}\``);
  const claimed = claimUntold(serverUrl, memberId, mycoHome);
  out(claimed === 0 ? `Myco knows whose every session kept for ${serverUrl} is; nothing to claim.`
    : `${count(claimed, 'session is', 'sessions are')} yours now. Run \`myco member drain --all\` to send ${claimed === 1 ? 'it' : 'them'}.`);
  return true;
}
