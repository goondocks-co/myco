import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { describe, expect, it } from 'bun:test';
import { PROJECT_HEADER, PROTOCOL_HEADER } from '@myco/member/constants.js';
import { deploymentHeaders, resolveDeploymentUpstream } from '@myco/mcp/deployment-upstream.js';

/**
 * The Deployment upstream a declared credential source resolves to: the
 * `/mcp` and `/health` URLs under the member's server, and the three headers
 * every member request carries. The bridge and the CLI both build on this.
 */
describe('deployment upstream', () => {
  const token = MYCO_TOKENS.member.format('A'.repeat(43));

  it('is null when no credential resolves', () => {
    const lines: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      expect(resolveDeploymentUpstream('env', { env: {} })).toBeNull();
    } finally {
      process.stderr.write = original;
    }
    expect(lines.join('')).toContain('are not set');
  });

  it('carries the credential, the member protocol, and the Project on every request', () => {
    expect(Object.keys(deploymentHeaders({ token, projectId: 'p' })).sort()).toEqual(['authorization', PROJECT_HEADER, PROTOCOL_HEADER].sort());
  });
});
