# Writing a plugin

A plugin is a module whose default export has `runners`, `ci` or both. Add it to `plugins` in `orphan-tests.config.json`, as a relative path or a package name.

```js
export default { runners: [myRunner], ci: [myCi] };
```

## Runner plugins

```ts
interface RunnerPlugin {
  name: string;
  parse(command: string[], cwd: string): RunnerCall | null;
  listFiles(call: RunnerCall): Promise<string[]>;
}
```

**`parse`** gets one command, already split into words. Wrappers such as `npx` and package scripts are already removed, so `npm test` arrives as `["vitest", "run"]`. Return:

| Return | When |
|---|---|
| `null` | It is not your command |
| `{ runner, cwd, args }` | It is. `runner` is your plugin's `name` |
| the same with `problem: "why"` | It is yours, but its files cannot be known |
| the same with `runsNothing: true` | It runs no tests, such as `--version` |

Remove arguments that only shrink one run, such as `--shard`. A value known only when CI runs is marked inside the word. If one is left in `args`, the command is reported as unclear for you.

**`listFiles`** returns the absolute paths the runner would execute. It must not run any test or write to the repo. Ask the runner itself instead of copying its matching rules. If it throws, the command is reported as unclear.

Plugins are asked before the built-in runners. [`examples/node-test-plugin.mjs`](../examples/node-test-plugin.mjs) is a small, complete example. The tool has its own, fuller support for `node --test`; the example is kept because it is short.

## CI plugins

```ts
interface CiPlugin {
  name: string;
  collect(context: { root: string; trackedFiles: string[] }): Promise<CiCommand[]>;
}
```

Return every command the CI system runs, or an empty list if the repo does not use it:

```js
{
  run: "npm test",                // shell text
  cwd: "/repo/packages/api",      // absolute
  trigger: "automatic",           // or "manual", or "never" if switched off
  source: { file: ".gitlab-ci.yml", line: 12, label: "job test" },
}
```

Set `problem` if a step may run tests but cannot be read. The core expands scripts and finds the runners.

### GitLab CI example

Copy [gitlab-ci-plugin.mjs](../examples/gitlab-ci-plugin.mjs) into the root of the project you check.
Install `yaml` version 2 as a development dependency and add this to `orphan-tests.config.json`:

```json
{ "plugins": ["./gitlab-ci-plugin.mjs"] }
```

The example reads a single tracked `.gitlab-ci.yml`. It handles script lists, default before and after
scripts, simple variables, local `extends` and manual jobs. It never downloads included files.
Includes, unresolved parents and unsupported job conditions leave unmatched tests unconfirmed.
