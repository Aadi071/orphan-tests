# orphan-tests

Find test files that no CI job runs, and learn why.

A green tick only covers the tests that CI actually starts. A test in the wrong folder, a mistyped path filter or a script nobody calls can leave files that never run, and nothing warns you. `orphan-tests` reads your GitHub Actions workflows, follows them down to Vitest, Jest, Playwright and `node --test`, and compares the files they run with the test files in your repo.

```
$ npx orphan-tests

Never run by CI (2)
  script never called: "test:old" in package.json
    old/cart.test.js
  no test command lists it
    lost/price.test.js

Warnings (1)
  "vitest run tset/" (.github/workflows/ci.yml:14, job test) matches no test files

41 test files: 39 run in CI, 2 never-runs
```

It never runs your tests and never writes to your repo.

## Use it

You need Node 22.12 or newer, and your project's dependencies must be installed. If your test config imports built files, build the project first. Listing files loads that config, and for Playwright also the test files, so **only run it on projects you trust**.

```sh
npx orphan-tests
```

To keep the version fixed, add it to your project with `npm install --save-dev orphan-tests`.

| Option | Meaning |
|---|---|
| `[folder]` | Any folder in the repo. Default: the current one |
| `-f, --format` | `text`, `json`, `github` (pull request annotations) or `markdown` (job summary) |
| `-c, --config` | Config file, relative to the repo root |
| `--verbose` | Also show the commands found, and what was assumed |

JSON output follows [`schema/report.schema.json`](schema/report.schema.json). Markdown output starts with the totals, then groups files by status and reason; it can be appended to `GITHUB_STEP_SUMMARY`.

### In GitHub Actions

```yaml
- run: npm ci
- run: npx orphan-tests --format github
```

To write a Markdown report to the job summary instead, use:

```yaml
- run: npx orphan-tests --format markdown >> "$GITHUB_STEP_SUMMARY"
```

## What the results mean

| Status | Meaning | Fails the check |
|---|---|---|
| `runs` | An automatic workflow runs it | No |
| `manual-only` | Only a `workflow_dispatch` workflow runs it | No |
| `never-runs` | Every command was understood, and none lists it | Exit code 1 |
| `unconfirmed` | A command that may run it could not be understood | Exit code 2 |
| `ignored` | You listed it as deliberate | No |

If a run has both `never-runs` and `unconfirmed` files, the exit code is 1. Exit code 2 also means the check could not finish, for example because dependencies are missing.

## Configuration

Optional file `orphan-tests.config.json` in the repo root:

```json
{
  "$schema": "https://unpkg.com/orphan-tests@latest/schema/config.schema.json",
  "ignore": [{ "path": "tests/manual/**", "reason": "Needs a real card reader" }],
  "commands": [
    { "cwd": "packages/api", "run": "vitest run", "replaces": "make test" }
  ],
  "candidates": ["**/*.check.ts"],
  "plugins": ["./my-plugin.mjs"]
}
```

- **`ignore`**: test files that are not meant to run in CI. A reason is required.
- **`commands`**: commands to treat as if CI ran them. `replaces` names the unclear command that this entry explains, exactly as the report shows it. It can also be used without `run`.
- **`candidates`**: extra patterns for test files with unusual names.
- **`plugins`**: more runners or CI systems. See [Writing a plugin](docs/plugins.md).

## What it understands

- **Test candidates:** files with names such as `cart.test.js`, `cart.spec.ts`, `cart_test.js` and `cart-test.ts`, or files in `__tests__/`, that contain test calls.
- **Runners:** Vitest 2.1 or newer (including [Vite+ `vp test`](https://viteplus.dev/guide/test)), Jest, Mocha 10 or newer, Playwright 1.30 or newer, `bun test` with Bun 1.1 or newer, and Node's own `node --test`.
- **Shells:** bash and PowerShell steps, including arrays, functions and nested commands.
- **File patterns:** in bash, an unquoted `tests/**/*.test.js` reaches only one folder deep. Files missed this way are reported.
- **CI:** GitHub Actions, including matrix values, local reusable workflows and local composite actions.
- **Scripts:** simple local `.sh` files, npm, pnpm, yarn and Bun scripts at any depth, workspaces and filters, and common wrappers such as `npx`, `cross-env`, `npm-run-all`, `concurrently` and `start-server-and-test`.
- **Turbo:** `turbo run` is followed through `turbo.json` to the package scripts it starts, including `dependsOn`, `--filter`, package configurations and arguments after `--`.

Nx, Cypress, `make` and scripts the tool cannot follow lead to `unconfirmed`, never to a guess. Use `commands` with `replaces` to settle them.

## Limits

- Vitest, Jest, Mocha and Playwright are asked for their own file lists. Mocha uses its own `loadOptions` and `collectFiles` so no test body runs. Playwright starts no browser, web server or global setup for this. Node cannot list its tests without running them, so for `node --test` its documented patterns are matched against the files in Git.
- Bun cannot list its tests either. So the real `bun test` runs in a temporary copy that has only the names of your test files and the `root` and `pathIgnorePatterns` settings. No code from your repo runs. Bun has to be installed, in the version that `packageManager`, `.bun-version` or `bun-version` in a workflow asks for. Otherwise the command is reported as unclear.
- Local `.sh` files are read without executing them. Plain commands such as `cd web && npm test` are followed. A script with functions, `if`, `case`, variables such as `$1` or `globstar` is not followed.
- Scripts that are not followed are read together with the files they use. If they could start a test runner, they are reported as unclear.
- A test command behind something the tool cannot follow exactly, such as `find -exec`, `xargs`, `ssh` or an unknown wrapper like `retry npx jest`, is reported as unclear.
- Conditions such as `if: github.ref == ...`, and branch or path filters, are assumed to pass. `--verbose` lists the `if` conditions.
- Turbo's `--affected` and Git filters such as `[main]` are read as every package, because each one changes at some point.
- Turbo hides environment variables that `turbo.json` does not list. This is not checked, so a test config that needs one may be read differently.
- Tests skipped inside a file (`test.skip`, `test.only`, `-t`) are not detected. Playwright's `--grep` is followed.
- A Playwright file that only creates its tests when a secret is set looks empty here, because secrets are not known.
- Unknown programs with no sign of running tests are assumed to be unrelated. `--verbose` lists them.
- Yarn Plug'n'Play is not supported yet.

## Contributing

Ideas, bug reports and plugins are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[MIT](LICENSE)
