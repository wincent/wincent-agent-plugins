---
name: git-commit
description: Create a commit (or draft a commit message) in a Git repository. Always load before running `git commit` or drafting a commit message.
---

# Create a commit (or draft a commit message) in a Git repository

Your user may invoke this skill explicitly with a slash command, or informally with a phrase like "commit this" or "suggest a commit message". If they use a loose instruction like "commit this" your first task is to determine whether you are working in a Git repository and should make a Git commit (using this skill), or you are working in a Jujutsu repo and should create a Jujutsu commit (using the dedicated Jujutsu commit skill).

## Determining the repository type

**IMPORTANT:** Always identify the repository root of the current working directory before making a commit. You must ensure that you are actually in a repo, and that the repo uses the specific version control system that you intend to use to create the commit.

Most frequently, you will be in a Git repository (which you can determine via the presence of a `.git` directory and the absence of a `.jj` directory in the current working directory's repository root). In Git repositories, you should use this skill to create commits.

Less frequently, you will find yourself in a Jujutsu repository (which you can determine via the presence of a `.jj` directory in the current working directory's repository root). In Jujutsu repositories, you should use the dedicated Jujutsu commit skill to create commits. For general information on Jujutsu, see the Jujutsu version-control skill.

## Creating Git commits

Generally, if your user wants you to commit only a subset of the changes in the working directory, they will instruct you to do so. Nevertheless, if you determine that there are unrelated changes waiting to be committed, you should clarify with the user how they wish to split them up into distinct commits, rather than committing them all at once.

Usually, you will include all changes in the working directory in the commit (that is, you should run `git diff` to see what the changes are, and/or `git diff --staged` to see what has already been staged).

### Passing multi-line commit messages

Pass multi-line commit messages via stdin using `-F -` with a single-quoted heredoc:

```bash
git commit -F - <<'EOF'
feat: subject line

Body paragraph, wrapped to 72 columns.
EOF
```

Do **not** wrap a heredoc inside command substitution such as `git commit -m "$(cat <<'EOF' ...)"`. On macOS, `/bin/bash` (Bash 3.2) has a parser quirk where a single-quoted heredoc inside `"$(...)"` fails with ``unexpected EOF while looking for matching `''`` whenever the message contains an odd number of single quotes or apostrophes (for example, `doesn't` or `user's`). Passing the message over stdin with `-F -` avoids command-substitution quoting pitfalls altogether.

## Common instructions

1. Run commands to see what can and should be included in the commit.
2. Note that your user may have asked you to create or update "plan" files under `.agent-notes/`, a directory which may be ignored via the global `~/.config/git/ignore` file: these plan files should never be included in a commit as they are intended to be local-only aids to development.
3. Create a commit message with:
   - A subject of 72 characters or less in Conventional Commits format. It MUST start with a type (see the table below for the full list), followed by a statement that begins with a verb (eg. "add", "remove", "rename" etc) and describes _what_ the commit does (eg. "docs: add migration notes" or "fix: avoid double-render in list component"). In repositories that make use of scopes, you can include a scope in parentheses (eg. "chore(frontend): update copyright year" or "feat(login): add support for magic links").
   - A blank line.
   - A brief statement of the motivation for the changes, followed by a detailed but concise description of the changes themselves, and steps taken to verify correctness and efficacy. Wrap the body to 72 characters, using basic Markdown syntax.
   - If you were involved in the preparation of the changes, include a `Co-Authored-By:` trailer identifying the assistant. Derive both fields from your system prompt: use the model name and version as the author name (eg. "Claude Opus 5", "GPT-5.5", "Gemini 3.1 Pro") and the provider's standard `noreply` address as the email (eg. `noreply@anthropic.com`, `noreply@openai.com`, `noreply@google.com`). If either is unknown, fall back to `AI Assistant <noreply@example.com>`.

## Best practices

- Readability is paramount. Write the body in loose accordance with [ASD-STE100](https://asd-ste100.org/) (Simplified Technical English): short sentences, active voice, one idea per sentence, plain and consistent vocabulary, and no unnecessary jargon. Follow it only "loosely" because ASD-STE100 exists to make procedural and maintenance instructions unambiguous, whereas a commit message is mostly not procedural (the exception being any QA steps you describe); take the clarity-optimizing spirit of the standard rather than applying its rules literally.
- Include references to previous commits or other artifacts (documentation, PRs) that are relevant.

## Conventional Commits types

| Type     | When to use                                                                                        |
| -------- | -------------------------------------------------------------------------------------------------- |
| fix      | Bug fixes                                                                                          |
| feat     | New features                                                                                       |
| chore    | Content                                                                                            |
| refactor | Code improvements (eg. for better readability, easier maintenance etc) which don't change behavior |
| docs     | Documentation changes (including changes to code comments)                                         |
| test     | Changing or adding/removing tests                                                                  |
| perf     | Performance improvements                                                                           |
| style    | Formatting changes, automated lint fixes                                                           |

## Example

```
refactor: remove unused `recurse` setting

The `recurse` setting was never exposed to users. It is always `true` in
practice, except in the benchmarks, where we could override it via the
environment.

Remove the setting and the benchmark override. The tests and benchmarks
still pass, and the benchmarks show a small improvement (1.3% better CPU
time, 2.4% better wall time), most likely because we now do fewer
conditional checks.

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>
```

Substitute your own model identity and vendor `noreply` address per the rule above (eg. `GPT-5.5 <noreply@openai.com>`, `Gemini 3.1 Pro <noreply@google.com>` etc).
