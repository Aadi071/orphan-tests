# orphan-tests

Find test files that no CI job runs, and learn why.

A green tick only covers the tests that CI actually starts. A test in the wrong folder, a mistyped path filter or a script nobody calls can leave files that never run, and nothing warns you. `orphan-tests` reads your GitHub Actions workflows, follows them down to Vitest and Jest, and compares the runners' own file lists with the test files in your repo.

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

You need Node 22.12 or newer, and your project's dependencies must be installed. If your test config imports built files, build the project first. Listing files loads that config, so **only run it on projects you trust**.

> **Not on npm yet.** Until the first release, build it from source:
>
> ```sh
> git clone https://github.com/Aadi071/orphan-tests.git
> cd orphan-tests && npm ci && npm run build
> node dist/cli.js path/to/your/repo
> ```

| Option | Meaning |
|---|---|
| `[folder]` | Any folder in the repo. Default: the current one |
| `-f, --format` | `text`, `json` or `github` (pull request annotations) |
| `-c, --config` | Config file, relative to the repo root |
| `--verbose` | Also show the commands found, and what was assumed |

JSON output follows [`schema/report.schema.json`](schema/report.schema.json).

### In GitHub Actions

Once released on npm:

```yaml
- run: npm ci
- run: npx orphan-tests --format github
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
  "ignore": [{ "path": "tests/manual/**", "reason": "Needs a real card reader" }],
  "commands": [
    { "cwd": "packages/api", "run": "vitest run", "replaces": "turbo run test" }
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

- **Runners:** Vitest 2.1 or newer, and Jest.
- **CI:** GitHub Actions, including matrix values, local reusable workflows and local composite actions.
- **Scripts:** npm, pnpm and yarn scripts at any depth, workspaces and filters, and common wrappers such as `npx`, `cross-env`, `npm-run-all` and `concurrently`.

Turbo, Nx, Playwright, `make` and custom scripts lead to `unconfirmed`, never to a guess. Use `commands` with `replaces` to settle them.

## Limits

- Conditions such as `if: github.ref == ...`, and branch or path filters, are assumed to pass. `--verbose` lists the `if` conditions.
- Tests skipped inside a file (`test.skip`, `-t`) are not detected.
- Unknown programs with no sign of running tests are assumed to be unrelated. `--verbose` lists them.
- Yarn Plug'n'Play is not supported yet.

## Contributing

Ideas, bug reports and plugins are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[MIT](LICENSE)
