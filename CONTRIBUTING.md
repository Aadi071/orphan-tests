# Contributing

Thank you for helping. Small pull requests are the easiest to review.

## Set up

```sh
npm ci
npm test
npm run typecheck
npm run build && node dist/cli.js path/to/a/repo
```

## The one rule

**Never report `never-runs` unless every relevant command was understood.** A false alarm makes people stop using the tool. When in doubt, the answer is `unconfirmed`.

## Where things are

| File | Job |
|---|---|
| `src/candidates.ts` | Finds test files in the repo |
| `src/ci/github.ts` | Reads GitHub Actions workflows |
| `src/shell.ts`, `src/powershell.ts` | Split shell text into commands |
| `src/resolve.ts` | Follows scripts and wrappers to a runner, and decides what is unclear |
| `src/turbo.ts` | Follows `turbo run` through `turbo.json` to package scripts |
| `src/scripts.ts` | Reads local scripts to see if they could start tests |
| `src/runners/` | Gets the file lists of Vitest, Jest, Mocha, Playwright, `bun test` and `node --test` |
| `src/analyze.ts` | Compares the lists and gives reasons |

## Tests

Tests create small git repos, each showing one real situation. See `test/fixture.ts`. A bug fix needs a test that fails without it. For a wrongly read command, one line in the table in `test/resolve.test.ts` is often enough.

## Good first contributions

- A command that is reported as unclear but could be understood
- Programs that can never run tests, for the `HARMLESS` list in `src/resolve.ts`
- A [plugin](docs/plugins.md) for Cypress, Nx or another CI system
