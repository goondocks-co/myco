import { describe, expect, it } from 'bun:test';
import { MAX_REMOTE_CHARS, normalizeRemote } from '@goondocks/myco-shared/member-protocol';

describe('normalizeRemote', () => {
  it('maps every written form of one repository to one name', () => {
    const forms = [
      'git@github.com:goondocks/myco.git',
      'git@github.com:goondocks/myco',
      'ssh://git@github.com/goondocks/myco.git',
      'https://github.com/goondocks/myco.git',
      'https://github.com/goondocks/myco',
      'https://github.com/goondocks/myco/',
      'http://github.com/goondocks/myco.git',
      'git://github.com/goondocks/myco.git',
      'https://user:token@github.com/goondocks/myco.git',
      'ssh://git@github.com:22/goondocks/myco.git',
      'HTTPS://GitHub.com/goondocks/myco.git',
    ];
    expect(forms.map(normalizeRemote)).toEqual(forms.map(() => 'github.com/goondocks/myco'));
  });

  it('keeps path case in the member protocol', () => {
    expect(normalizeRemote('git@github.com:goondocks/Myco.git')).toBe('github.com/goondocks/Myco');
    expect(normalizeRemote('git@github.com:goondocks/myco.git')).toBe('github.com/goondocks/myco');
  });

  it('keeps two hosts apart, so different remotes never merge', () => {
    expect(normalizeRemote('git@gitlab.com:goondocks/myco.git')).toBe('gitlab.com/goondocks/myco');
    expect(normalizeRemote('git@github.com:goondocks/myco.git')).toBe('github.com/goondocks/myco');
  });

  it('answers null for anything that is not a remote', () => {
    const notRemotes = [
      '',
      '   ',
      'proj_0123456789abcdef0123456789abcdef',
      'myco',
      '/Users/chris/Repos/myco',
      'https://github.com',
      'https://github.com/',
      'ftp://github.com/goondocks/myco.git',
      'not a remote at all',
      `https://github.com/${'a'.repeat(MAX_REMOTE_CHARS)}`,
      // Local paths on Windows, by drive letter, forward slashes, or a share.
      'C:\\Users\\chris\\upstream.git',
      'c:\\Users\\chris\\upstream',
      'C:/Users/chris/upstream.git',
      'D:repos/upstream.git',
      '\\\\server\\share\\upstream.git',
      'git@host:repos\\upstream.git',
      'file:///Users/chris/upstream.git',
    ];
    expect(notRemotes.map(normalizeRemote)).toEqual(notRemotes.map(() => null));
  });
});

