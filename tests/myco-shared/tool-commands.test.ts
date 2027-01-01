import { describe, expect, it } from 'bun:test';
import { startedPrograms } from '@goondocks/myco-shared/activity/commands';

const started = (command: unknown) => startedPrograms(command).programs.map(({ program, args }) => [program, ...args].join(' '));

describe('which programs a command line starts', () => {
  it.each<[string, unknown, string[]]>([
    ['one program', 'routr launch --name a', ['routr launch --name a']],
    ['a path, assignments and words before it', 'A=1 B="x y" time ~/.local/bin/routr send', ['routr send']],
    ['several in one line', 'cd /r && routr wait; hypha link | tail -3 || routr stop &', ['cd /r', 'routr wait', 'hypha link', 'tail -3', 'routr stop']],
    ['a line continued on the next', 'routr launch \\\n  --name a\nrouter', ['routr launch --name a', 'router']],
    ['what a substitution runs', 'X=$(routr dispatch --json 2>&1) && echo "$(hypha status)"', ['routr dispatch --json', 'hypha status', 'echo $()']],
    ['a shell that is given a line', `bash -lc 'cd /r && routr launch'`, ['cd /r', 'routr launch']],
    ['the words a program is started with', ['/bin/zsh', '-lc', `echo 'it''s' && routr launch`], ['echo its', 'routr launch']],
    ['loops and conditions', 'for a in routr hypha; do routr stop; done; if [[ $a && routr ]]; then hypha link; fi', ['for a in routr hypha', 'routr stop', 'done', '[[ $a && routr ]]', 'hypha link', 'fi']],
    ['a list, a case and a subshell', 'a=(routr launch); case $x in routr|hypha) hypha a;; (*) ls;; esac; (cd /r; routr b); if (routr c); then ls; fi', ['hypha a', 'ls', 'cd /r', 'routr b', 'routr c', 'ls', 'fi']],
    ['a case in a substitution', 'X=$(case a in a) routr a; esac); if b; then case c in\n d | routr)\n hypha d ;;\n e) ;;\n esac; fi; ls', ['routr a', 'b', 'hypha d', 'fi', 'ls']],
    ['what stands in back quotes', 'routr a --name `date +%s` "`hypha b \\`ls\\``"', ['date +%s', 'ls', 'hypha b $()', 'routr a --name $() $()']],
    ['redirections', 'routr a >out.txt 2>&1 <in.txt &>all.txt b', ['routr a b']],
  ])('%s', (_, command, expected) => expect(started(command)).toEqual(expected));

  it.each<[string, string, string[]]>([
    ['quoted text', `echo "then routr launch" 'routr launch; routr stop'`, ['echo then routr launch routr launch; routr stop']],
    ['a comment', 'ls # routr launch\n# routr stop', ['ls']],
    ['a document, and goes on after it', "cat > f <<'EOF' && ls\nroutr launch\nit's\nEOF\nhypha link", ['cat', 'ls', 'hypha link']],
    ['a document whose last line goes on', 'cat <<EOF\na\\\nEOF\nroutr launch\nEOF\nls', ['cat', 'ls']],
    ['a document that is as it stands', "cat <<'EOF'\na\\\nEOF\nls", ['cat', 'ls']],
    ['a sum', '(( routr == 0 )) && ls; for ((i=0; routr<2; i++)); do ls; done', ['ls', 'for', 'ls', 'done']],
    ['what a script is given', `bash run.sh -c 'routr launch'; bash -eo pipefail -c 'routr wait'`, ['bash run.sh -c routr launch', 'routr wait']],
    ['a document in a substitution', 'git commit -m "$(cat <<EOF\nroutr launch\nEOF\n)" && ls', ['cat', 'git commit -m $()', 'ls']],
    ['the word after a program', 'which routr; xargs routr launch; grep -r routr .', ['which routr', 'xargs routr launch', 'grep -r routr .']],
  ])('does not take a name for a program in %s', (_, command, expected) => expect(started(command)).toEqual(expected));

  it('leaves out what can not be read with certainty, and keeps what came before it', () => {
    expect(started('routr launch\necho "open routr stop')).toEqual(['routr launch']);
    expect(started('hypha link\ncat <<EOF\nrouter')).toEqual(['hypha link', 'cat']);
    expect([started('$('.repeat(50) + 'routr'), started(undefined), started({ command: 'routr' }), started([1, 2])]).toEqual([[], [], [], []]);
  });
});
