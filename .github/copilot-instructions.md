# Reviewing Myco

This project keeps its decisions and known traps in Myco itself, which you reach through the `myco` tools.

Before you review a change, call `myco_search` with one plain question about each part it touches, such as "why
does an outbox drain on a lease?". Search again before you report code that looks odd or needlessly strict: it is
often there for a reason. Open a result that matters with the tool it names.

- If a past decision explains the code, don't report it as a problem.
- If the change goes against a past decision, or brings back a trap that was already found, say so and give
  the reason in your own words.
- What you find is background and can be out of date. The code and the documents in `docs/` come first.
- This repository is public. Don't quote sessions, names or message text from Myco in a comment.

If the tools are missing or don't answer, review as usual.

Report what would go wrong for someone who uses Myco: lost or leaked work, a wrong answer, a command that fails, a page
that says something untrue, an update that breaks a machine. Leave out cases that need several unlikely things at once.

The suite is kept small on purpose; [what we test](../docs/development/testing.md) says what belongs in it.

- Don't ask for more tests, and don't report missing coverage of new code.
- Do say so when a change removes the last test of something on that page's list of what must never happen.
- Do say so when a change adds tests of wording, of internals or of a single finding.
