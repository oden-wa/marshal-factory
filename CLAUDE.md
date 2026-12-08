# Rules for agents

This repository is public. Each rule names what enforces it. When the owner corrects a mistake that a rule here already covers, make the rule's check catch it instead of adding more text.

| Rule | Enforced by |
| --- | --- |
| Commits use oden-wa's address or a GitHub noreply address. | `.githooks/pre-push`. `bun install` copies it into the clone's hooks; in a clone that never ran it, run `bun run prepare`. |
| Commits never name a private organization or repository. | `.githooks/pre-push`, against the clone's `.git/info/private-patterns`. PR titles, bodies and comments are not checked: run `grep -iE -f .git/info/private-patterns` on them before posting. |
| The production panel's origin is written only in `lib/panel-origin.ts`. | ESLint `factory/no-deploy-url`, tested by `scripts/lint-boundary-regressions.ts`. Markdown is not checked. |
| Only `lib/sources` imports a source adapter or the Linear client. | ESLint `no-restricted-imports` and `no-restricted-syntax`, tested by `scripts/lint-boundary-regressions.ts`. |
| Only `runner/merge-service.ts` merges a pull request. | ESLint `no-restricted-properties`. |
| Regressions never write to the production database. | `scripts/test-guard.ts`. |
| Merge a pull request, force-push, or amend a pushed commit only when the owner asks for it in that message. | Nothing. This is a judgment call. |
