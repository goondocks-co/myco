import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { SHARING_TEXT, type InvitationOffer, type InvitationRefused } from '@goondocks/myco-shared/sharing';
import { Join } from '../../packages/myco-server/ui/src/pages/Join';

const KEY = MYCO_TOKENS.invitation.format('k'.repeat(43));
const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; window.location.hash = ''; });

/** Opens the page an invitation link leads to; answers what it asked the server. */
function open(answer: () => Response): { address: string; body: unknown }[] {
  const asked: { address: string; body: unknown }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => { asked.push({ address: String(input), body: JSON.parse(String(init?.body)) }); return answer(); }) as typeof fetch;
  window.location.hash = KEY;
  render(<MemoryRouter><Join /></MemoryRouter>);
  return asked;
}
const commands = () => [...document.querySelectorAll('code')].filter((code) => code.textContent!.includes(KEY)).length;

describe('the page an invitation opens', () => {
  it('shows a new person the projects, what joining shares and the server’s terms, with the key in no address', async () => {
    const offer: InvitationOffer = { open: true, for: 'person', role: 'member', projects: ['Apollo', 'Borealis'], text: SHARING_TEXT, terms: 'https://example.com/terms', accept: 'abc' };
    const asked = open(() => Response.json(offer));
    await waitFor(() => expect(document.body.textContent).toContain('Apollo, Borealis'));
    for (const { title } of SHARING_TEXT) expect(screen.getByRole('heading', { name: title })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'https://example.com/terms' }).getAttribute('href')).toBe('https://example.com/terms');
    expect(commands()).toBe(1);
    expect(asked).toEqual([{ address: '/members/invitation', body: { key: KEY } }]);
  });

  it('says why a refused invitation can’t be used, and offers no command', async () => {
    const refused: InvitationRefused = { open: false, code: 'enrollment_used', reason: 'this link has already been used' };
    open(() => Response.json(refused));
    expect((await screen.findByRole('alert')).textContent).toContain('This link has already been used');
    expect(commands()).toBe(0);
  });

  it('keeps the commands when the server could not be reached', async () => {
    open(() => { throw new TypeError('offline'); });
    await screen.findByRole('alert');
    expect(commands()).toBe(1);
  });
});
