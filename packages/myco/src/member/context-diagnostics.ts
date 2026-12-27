import crypto from 'node:crypto';
import { deploymentKeyFor, deploymentUrl } from './registry.js';
import type { Login } from './session-owner.js';

const memberMark = (memberId: string): string => `for ${crypto.createHash('sha256').update(memberId).digest('hex').slice(0, 16)}: `;

/** The exact prefix identifying one Deployment and Project's prompt answers in the shared helper log, and the member they were asked as. */
export function promptContextLogPrefix(serverUrl: string, projectId: string, login: Login | null = null): string {
  return `[myco] context ${deploymentKeyFor(serverUrl)} ${projectId}: ${login?.memberId === undefined ? '' : memberMark(login.memberId)}`;
}

/**
 * Whether a line of the shared helper log is about one Deployment and Project's prompt answers and may be shown to
 * `login`: one asked as another member is not.
 */
export function isPromptContextLogLine(line: string, serverUrl: string, projectId: string, login: Login | null): boolean {
  const stamped = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z (.*)$/.exec(line);
  const prefix = `${deploymentUrl(serverUrl)} ${projectId} ${promptContextLogPrefix(serverUrl, projectId)}`;
  if (stamped === null || !stamped[1]!.startsWith(prefix)) return false;
  const said = stamped[1]!.slice(prefix.length);
  return !/^for [0-9a-f]{16}: /.test(said) || (login?.memberId !== undefined && said.startsWith(memberMark(login.memberId)));
}
