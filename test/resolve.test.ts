import path from "node:path";
import { describe, expect, it } from "vitest";
import { trackedFiles } from "../src/candidates.js";
import { TrackedFiles } from "../src/files.js";
import { Packages } from "../src/packages.js";
import { relative } from "../src/paths.js";
import { Resolver } from "../src/resolve.js";
import { bunTest } from "../src/runners/bun.js";
import { jest } from "../src/runners/jest.js";
import { nodeTest } from "../src/runners/node.js";
import { playwright } from "../src/runners/playwright.js";
import { vitest } from "../src/runners/vitest.js";
import { repo } from "./fixture.js";

const root = repo({
  "package.json": {
    private: true,
    packageManager: "yarn@4.19.0",
    workspaces: ["packages/*", "!packages/skip"],
    scripts: { cycle: "./package-cycle.sh", test: "vitest run", "test:a": "jest a", "test:b": "jest b", all: "run-s test:*", pretest: "jest pre", build: "node build.js" },
  },
  "packages/one/package.json": { name: "@x/one", scripts: { test: "jest one" } },
  "packages/two/package.json": { name: "@x/two", private: true, scripts: { test: "jest two" } },
  "packages/skip/package.json": { name: "skip", scripts: { test: "jest skip" } },
  "build.js": "console.log(1)",
  "commented.js": "/* runs in the test job */\n// test\nconsole.log(1)",
  "tests.js": "require('child_process').spawn('npx', ['vitest'])",
  "lib/a.test.mjs": "",
  "lib/deep/er/b.test.mjs": "",
  "reads-tests.mjs": "import fs from 'node:fs'; fs.readdirSync('tests'); console.log('vitest')",
  "spawns-git.mjs": "import { execSync } from 'node:child_process'; execSync('git log')",
  "indirect.mjs": "import './lib/run.mjs'",
  "lib/run.mjs": "import { spawnSync } from 'child_process'; spawnSync('pnpm', ['test'])",
  "imports-test.mjs": "import './lib/a.test.mjs'",
  "calls.sh": "echo hi\n./deeper.sh",
  "deeper.sh": "npx jest",
  "scripts/ci.sh": "#!/usr/bin/env bash\nset -eu\ncd packages/one && npm test",
  "args.sh": 'npx vitest run "$1"',
  "branch.sh": "case unit in unit) npx vitest run ;; esac",
  "function.sh": "run() { npx jest; }\nrun",
  "loop.sh": "sh again.sh",
  "again.sh": "./loop.sh",
  "package-cycle.sh": "npm run cycle",
  "conditional.sh": "if true; then npx vitest run; fi",
  "dynamic.sh": "echo $1\nnpx vitest run",
  "other.sh": "#!/usr/bin/env python\nimport subprocess\nsubprocess.run(['npx', 'vitest', 'run'])",
  "deploy.sh": 'if [ -z "$TOKEN" ]; then exit 1; fi\ncurl -X POST "$URL"',
  "globstar.sh": "shopt -s globstar\njest lib/**/*.test.mjs",
  "globs.sh": "jest lib/**/*.test.mjs",
  "zsh.sh": "#!/usr/bin/env zsh\njest lib/**/*.test.mjs",
  "group.sh": "{ . ./deeper.sh; }",
  "command.sh": "command npx jest",
  "find.sh": "find . -name '*.test.js' -exec npx jest {} +",
  "clean.sh": "find dist -name '*.map' -delete\nnpx jest",
  "retry.sh": 'for i in 1 2 3; do "$@" && break; done',
  "tools/checks.sh": "if true; then npx jest; fi",
  "tools/build.sh": "if true; then npx tsc; fi",
  "tools/run.mjs": "import { spawnSync } from 'child_process'; spawnSync('npx', ['jest'])",
  "functions.sh": "verify() { npx jest; }",
  "env.sh": "export A=1",
  ".env.test": "A=1",
  "scoped.sh": "export FLAVOR=inner\nnpx jest",
  "plain.sh": "echo test\ngit push",
  "tool.py": "print('run jest')",
});
const tracked = trackedFiles(root);
const files = new TrackedFiles(root, tracked);
const resolver = new Resolver(root, new Packages(root, tracked), [vitest, jest, playwright, nodeTest(root, files), bunTest(root, files)], files);

function calls(run: string, env: Record<string, string> = {}, shell = "bash"): string[] {
  return resolver.resolve(run, root, { env, shell }).calls.map(({ call }) => `${relative(root, call.cwd)}: ${[call.runner, ...call.args].join(" ")}`);
}
const unclear = (run: string, shell = "bash"): string[] => resolver.resolve(run, root, { shell }).unclear.map((item) => item.problem);

describe("pnpm dependency filters", () => {
  const graphRoot = repo({
    "package.json": { workspaces: ["packages/*"] },
    "packages/web/package.json": { name: "web", scripts: { test: "jest web" }, dependencies: { ui: "workspace:*" } },
    "packages/ui/package.json": { name: "ui", scripts: { test: "jest ui" }, dependencies: { core: "workspace:*" } },
    "packages/core/package.json": { name: "core", scripts: { test: "jest core" } },
    "packages/docs/package.json": { name: "docs", scripts: { test: "jest docs" } },
  });
  const graphTracked = trackedFiles(graphRoot);
  const graphResolver = new Resolver(graphRoot, new Packages(graphRoot, graphTracked), [vitest, jest, playwright, nodeTest(graphRoot, new TrackedFiles(graphRoot, graphTracked))], new TrackedFiles(graphRoot, graphTracked));
  const selected = (filter: string): string[] => graphResolver.resolve(`pnpm --filter ${filter} test`, graphRoot).calls.map(({ call }) => call.args[0]!).sort();
  const uncertain = (filter: string): string[] => graphResolver.resolve(`pnpm --filter '${filter}' test`, graphRoot).unclear.map(({ problem }) => problem);
  const resolverForRange = (range: string, localVersion = "1.0.0") => {
    const root = repo({
      "package.json": { workspaces: ["packages/*"] },
      "packages/web/package.json": {
        name: "web",
        version: "1.0.0",
        scripts: { test: "jest web" },
        dependencies: { ui: range },
      },
      "packages/ui/package.json": {
        name: "ui",
        version: localVersion,
        scripts: { test: "jest ui" },
      },
    });
    const tracked = trackedFiles(root);
    const files = new TrackedFiles(root, tracked);
    return {
      root,
      resolver: new Resolver(root, new Packages(root, tracked), [vitest, jest, playwright, nodeTest(root, files), bunTest(root, files)], files),
    };
  };

  it.each([
    ["web...", ["core", "ui", "web"]],
    ["...ui", ["ui", "web"]],
    ["web^...", ["core", "ui"]],
    ["...^ui", ["web"]],
  ])("selects the right workspace closure for %s", (filter, expected) => {
    expect(selected(filter)).toEqual(expected);
    expect(uncertain(filter)).toEqual([]);
  });

  it("combines dependency selectors with ordinary positive and negative filters", () => {
    expect(graphResolver.resolve("pnpm --filter web... --filter docs test", graphRoot).calls.map(({ call }) => call.args[0]!).sort()).toEqual(["core", "docs", "ui", "web"]);
    expect(graphResolver.resolve("pnpm --filter web... --filter !ui test", graphRoot).calls.map(({ call }) => call.args[0]!).sort()).toEqual(["core", "web"]);
  });

  it.each(["workspace:*", "file:../ui", "link:../ui"])(
    "follows an explicit local dependency protocol (%s)",
    (range) => {
      const { root, resolver } = resolverForRange(range);
      const result = resolver.resolve("pnpm --filter web... test", root);
      expect(result.calls.map(({ call }) => call.args[0]!).sort()).toEqual(["ui", "web"]);
      expect(result.unclear).toEqual([]);
    },
  );

  it.each(["web...", "...ui"])(
    "does not guess that a plain semver dependency is linked for %s",
    (filter) => {
      const { root, resolver } = resolverForRange("^1.0.0");
      const result = resolver.resolve(`pnpm --filter '${filter}' test`, root);
      expect(result.calls).toEqual([]);
      expect(result.unclear.map(({ problem }) => problem)).toEqual([
        expect.stringContaining("plain version range that pnpm may resolve from the registry"),
      ]);
    },
  );

  it("does not mark a plain range as ambiguous when it cannot match the local version", () => {
    const { root, resolver } = resolverForRange("^2.0.0");
    const result = resolver.resolve("pnpm --filter web... test", root);
    expect(result.calls.map(({ call }) => call.args[0]!)).toEqual(["web"]);
    expect(result.unclear).toEqual([]);
  });

  it("keeps a direct package selector certain when no dependency closure is requested", () => {
    const { root, resolver } = resolverForRange("^1.0.0");
    const result = resolver.resolve("pnpm --filter web test", root);
    expect(result.calls.map(({ call }) => call.args[0]!)).toEqual(["web"]);
    expect(result.unclear).toEqual([]);
  });

  it("keeps changed-file selectors unconfirmed", () => {
    expect(uncertain("...[main]")).toEqual([expect.stringContaining("filter ...[main] is not supported")]);
  });
});

describe("commands that reach a runner", () => {
  it.each<[string, string[]]>([
    ["npx --yes vitest@3 run a", [".: vitest a"]],
    ["vp test", [".: vitest"]],
    ["vp test --run --project node", [".: vitest --project node"]],
    ["pnpm exec vp test run unit", [".: vitest unit"]],
    ["pnpm exec jest a", [".: jest a"]],
    ["pnpm jest a", [".: jest a"]],
    ["yarn jest a", [".: jest a"]],
    ["npm exec -- jest a", [".: jest a"]],
    ["node --experimental-vm-modules node_modules/jest/bin/jest.js a", [".: jest a"]],
    ["./node_modules/.bin/vitest run", [".: vitest"]],
    ["cross-env TZ=UTC NODE_ENV=test jest a", [".: jest a"]],
    ["percy exec -- npx playwright test", [".: playwright"]],
    ["percy exec -- npx jest a", [".: jest a"]],
    ["percy exec --parallel -- npm run test:a -- --ci", [".: jest a --ci"]],
    ["mise exec node@22 -- npx jest a", [".: jest a"]],
    ["mise x -- npx jest a", [".: jest a"]],
    ["mise exec -C packages/one -- jest", ["packages/one: jest"]],
    ["mise --cd=packages/one x node@22 -- npm test", ["packages/one: jest one"]],
    ["mise -q -E ci exec -- npm run test:a -- --ci", [".: jest a --ci"]],
    ["mise exec node@22 -c 'npx jest a'", [".: jest a"]],
    ["volta run --node 22 npx jest a", [".: jest a"]],
    ["volta run --node=22 --no-yarn npx jest a", [".: jest a"]],
    ["volta --quiet run --node 22 --env A=1 npx jest a", [".: jest a"]],
    ["fnm exec --using=22 npx jest a", [".: jest a"]],
    ["fnm exec --using 22 pnpm exec vitest run a", [".: vitest a"]],
    ["fnm exec --using=22 -- npx jest a", [".: jest a"]],
    ["fnm --log-level quiet exec --using=22 npm run test:a -- --ci", [".: jest a --ci"]],
    ["CI=1 jest 'a b'", [".: jest a b"]],
    ["bash -c 'cd packages/one && jest'", ["packages/one: jest"]],
    ["bash calls.sh", [".: jest"]],
    ["bash -e calls.sh", [".: jest"]],
    ["bash -eo pipefail ./calls.sh", [".: jest"]],
    ["bash -e -o pipefail -- ./calls.sh", [".: jest"]],
    ["bash ./calls.sh -c unrelated", [".: jest"]],
    ["./clean.sh", [".: jest"]],
    ["bash < calls.sh", [".: jest"]],
    ["< calls.sh sudo bash -e", [".: jest"]],
    ["bash -s -- arg < 'scripts/ci.sh'", ["packages/one: jest one"]],
    ["cd packages/one && bash < ../../command.sh 2>&1 | tee log", ["packages/one: jest"]],
    ["cat calls.sh | bash", [".: jest"]],
    ["cat < ./calls.sh |\n  sh -s -- arg", [".: jest"]],
    ["cat calls.sh || jest a", [".: jest a"]],
    ["bash -c 'jest a' < calls.sh", [".: jest a"]],
    ["bash globs.sh", [".: jest lib/**/*.test.mjs"]],
    ["bash zsh.sh", [".: jest lib/**/*.test.mjs"]],
    ["command npx jest a", [".: jest a"]],
    ["A=1 command -p npx jest a", [".: jest a"]],
    ["command cd packages/one && npx jest", ["packages/one: jest"]],
    ["./command.sh", [".: jest"]],
    ['eval "npx jest a"', [".: jest a"]],
    ["nice -n 19 npx jest a", [".: jest a"]],
    ["c8 -r lcov jest a", [".: jest a"]],
    ["c8 --reporter lcov jest a", [".: jest a"]],
    ["c8 --reporter=lcov jest a", [".: jest a"]],
    ["nyc --reporter lcov jest a", [".: jest a"]],
    ["c8 --all jest a", [".: jest a"]],
    ["nyc --all --check-coverage jest a", [".: jest a"]],
    ['c8 -x "test/**" -n "src/**" -o cov jest a', [".: jest a"]],
    ['c8 --clean false jest a', [".: jest a"]],
    ['c8 --resolve . --wrapper-length 0 jest a', [".: jest a"]],
    ['nyc --exclude-after-remap false jest a', [".: jest a"]],
    ['nyc --nycrc-path x.json --parser-plugins jsx jest a', [".: jest a"]],
    ['nyc -s -- jest a', [".: jest a"]],
    ["sudo -E -u node npx jest a", [".: jest a"]],
    ["zsh -c 'jest lib/**/*.test.mjs'", [".: jest lib/a.test.mjs lib/deep/er/b.test.mjs"]],
    ["zsh <<X\njest lib/**/*.test.mjs\nX", [".: jest lib/a.test.mjs lib/deep/er/b.test.mjs"]],
    ["bash -O globstar -c 'jest lib/**/*.test.mjs'", [".: jest lib/a.test.mjs lib/deep/er/b.test.mjs"]],
    ["bash -c 'jest lib/**/*.test.mjs'", [".: jest lib/**/*.test.mjs"]],
    ["./scripts/ci.sh; jest after", ["packages/one: jest one", ".: jest after"]],
    ["sh scripts/ci.sh && sh scripts/ci.sh", ["packages/one: jest one", "packages/one: jest one"]],
    ["(cd packages/one && jest x); jest y", ["packages/one: jest x", ".: jest y"]],
    ["if [ -f x ]; then\n  jest a \\\n    b\nfi", [".: jest a b"]],
    ["jest a > log.txt 2>&1 | tee out", [".: jest a"]],
    ["cat <<EOF\njest no\nEOF\njest yes", [".: jest yes"]],
    ["# jest no\njest yes # jest no", [".: jest yes"]],
    ["dotenvx run -- npx jest a", [".: jest a"]],
    ["dotenvx run -f .env.ci -- npx jest a", [".: jest a"]],
    ["dotenvx run jest a", [".: jest a"]],
    ["npm test", [".: jest pre", ".: vitest"]],
    ["env-cmd -f .env npm test -- --ci", [".: jest pre", ".: vitest --ci"]],
    ["env-cmd -f .env jest -- a", [".: jest -- a"]],
    ["env-cmd -f .env -- jest a", [".: jest a"]],
    ["env-cmd -f .env.ci jest a", [".: jest a"]],
    ["env-cmd --file .env.ci jest a", [".: jest a"]],
    ["env-cmd --file=.env.ci --silent jest a", [".: jest a"]],
    ["env-cmd -e test -- jest a", [".: jest a"]],
    ["npm t -- x --shard=1/2", [".: jest pre", ".: vitest x"]],
    ["yarn run test:a c", [".: jest a c"]],
    ["npm run all", [".: jest a", ".: jest b"]],
    ["node --run test:a", [".: jest a"]],
    ["node --run=test:b", [".: jest b"]],
    // Unlike `npm test`, `node --run test` does not run `pretest`.
    ["node --run test", [".: vitest"]],
    ["node --run test:a -- c", [".: jest a c"]],
    ["node --env-file .env --run test", [".: vitest"]],
    ["node --env-file=.env --run test", [".: vitest"]],
    ["node -r ./setup.js --conditions dev --run=test:a -- c", [".: jest a c"]],
    ["node script.js --run test", []],
    ["node --no-warnings script.ts --run test", []],
    ["node --experimental-vm-modules node_modules/vitest/vitest.mjs --run", [".: vitest"]],
    ["node --no-warnings ./node_modules/.bin/vitest --run a", [".: vitest a"]],
    ["node --env-file .env script.js --run test", []],
    ["npm run test --workspace=@x/one", ["packages/one: jest one"]],
    ["npm test -w packages/two", ["packages/two: jest two"]],
    ["npm test --workspaces", ["packages/one: jest one", "packages/two: jest two"]],
    ["npm --prefix packages/one test", ["packages/one: jest one"]],
    ["pnpm -r test", ["packages/one: jest one", "packages/two: jest two"]],
    ["pnpm --filter '@x/*' --filter '!@x/two' test", ["packages/one: jest one"]],
    ["pnpm --filter ./packages/two run test extra", ["packages/two: jest two extra"]],
    ["pnpm --filter @x/one exec vitest run", ["packages/one: vitest"]],
    ["yarn workspace @x/one test", ["packages/one: jest one"]],
    ["yarn workspaces foreach -A run test", [".: jest pre", ".: vitest", "packages/one: jest one", "packages/two: jest two"]],
    ["yarn workspaces foreach --all run test", [".: jest pre", ".: vitest", "packages/one: jest one", "packages/two: jest two"]],
    ["yarn workspaces foreach -Apt run test", [".: jest pre", ".: vitest", "packages/one: jest one", "packages/two: jest two"]],
    ["yarn workspaces foreach -pA run test", [".: jest pre", ".: vitest", "packages/one: jest one", "packages/two: jest two"]],
    ["yarn workspaces foreach -tA -j 2 run test", [".: jest pre", ".: vitest", "packages/one: jest one", "packages/two: jest two"]],
    ["yarn workspaces foreach -W run test", [".: jest pre", ".: vitest", "packages/one: jest one", "packages/two: jest two"]],
    ["yarn workspaces foreach -Wpt run test", [".: jest pre", ".: vitest", "packages/one: jest one", "packages/two: jest two"]],
    ["yarn workspaces foreach --worktree run test", [".: jest pre", ".: vitest", "packages/one: jest one", "packages/two: jest two"]],
    ["yarn workspaces foreach -pt run test", [".: jest pre", ".: vitest", "packages/one: jest one", "packages/two: jest two"]],
    ["cd packages/one && yarn workspaces foreach -A run test", [".: jest pre", ".: vitest", "packages/one: jest one", "packages/two: jest two"]],
    ["yarn workspaces foreach -A --no-private run test", ["packages/one: jest one"]],
    ["yarn workspaces run test", ["packages/one: jest one", "packages/two: jest two"]],
    ["yarn workspaces foreach -A --include @x/* run test", ["packages/one: jest one", "packages/two: jest two"]],
    ["yarn workspaces foreach -A --exclude @x/two run test", [".: jest pre", ".: vitest", "packages/one: jest one"]],
    ["yarn workspaces foreach -A --exclude two run test", [".: jest pre", ".: vitest", "packages/one: jest one", "packages/two: jest two"]],
    ["yarn workspaces foreach -A --include @x/* --exclude @x/two run test", ["packages/one: jest one"]],
    ["yarn workspaces foreach -A --include=@x/two run test", ["packages/two: jest two"]],
    ["yarn workspaces foreach -A --exclude=@x/one run test", [".: jest pre", ".: vitest", "packages/two: jest two"]],
    ["yarn workspaces foreach -A --include @x/one --include @x/two run test", ["packages/one: jest one", "packages/two: jest two"]],
    ["yarn workspaces foreach -A --include ./packages/one run test", ["packages/one: jest one"]],
    ["concurrently -k 'jest a' npm:test:b", [".: jest a", ".: jest b"]],
    ["concurrently jest", [".: jest"]],
    ["conc jest", [".: jest"]],
    ["concurrently 'npm:test:*'", [".: jest a", ".: jest b"]],
    ["concurrently 'npm:test:*(!b)'", [".: jest a"]],
    ["concurrently 'npm:test:* -- --ci'", [".: jest a --ci", ".: jest b --ci"]],
    ["concurrently 'npm run test:*'", [".: jest a", ".: jest b"]],
    ["concurrently 'yarn run test:*(!a) --ci'", [".: jest b --ci"]],
    ["concurrently 'npm:test:a -- --ci'", [".: jest a --ci"]],
    ["concurrently node:test:a 'node:test:*(!a)'", [".: jest a", ".: jest b"]],
    ["concurrently \"'npm:test:*'\"", [".: jest a", ".: jest b"]],
    ["concurrently '\"jest\" a \"b\"'", [".: jest a b"]],
    ["concurrently -kr npm:test:a npm:test:b", [".: jest a", ".: jest b"]],
    ["concurrently -i jest", [".: jest"]],
    ["concurrently --handle-input jest", [".: jest"]],
    ["concurrently --handle-input --default-input-target jest vitest", [".: vitest"]],
    ["concurrently --default-input-target=jest vitest", [".: vitest"]],
    ["concurrently -n a,b 'jest a' 'jest b'", [".: jest a", ".: jest b"]],
    ["concurrently --names=jest vitest", [".: vitest"]],
    ["concurrently -n jest -- vitest", [".: vitest"]],
    ["echo jest && npm ci && npm run build", []],
    ["jest --version", []],
    ['pnpm run "/^test:.*/"', [".: jest a", ".: jest b"]],
    ["npm cit", [".: jest pre", ".: vitest"]],
    ["bunx jest a && bun jest b", [".: jest a", ".: jest b"]],
    ["bun test", [".: bun"]],
    ["bun test lib ./lib/a.test.mjs", [".: bun lib ./lib/a.test.mjs"]],
    ["bun test --bail --timeout 500 -t name --coverage --preload ./setup.ts --env-file=.env.test --isolate lib", [".: bun lib"]],
    ["bun test --retry 2 --path-ignore-patterns 'lib/**'", [".: bun --retry 2 --path-ignore-patterns lib/**"]],
    ["bun test --environment=jsdom --shard=1/3 -- lib", [".: bun -- lib"]],
    ["bun --bun --env-file=.env.test test lib", [".: bun lib"]],
    ["bun --cwd=packages/one test one", ["packages/one: bun one"]],
    ["bun test --cwd packages/one one", ["packages/one: bun one"]],
    ["bun test one --cwd=packages/one", ["packages/one: bun one"]],
    ["bun run --silent test:a", [".: jest a"]],
    ["bun run --cwd=packages/one test", ["packages/one: jest one"]],
    ["bun run --cwd packages/one test", ["packages/one: jest one"]],
    ["bun run --filter @x/one test", ["packages/one: jest one"]],
    ["bun run --filter=@x/one test a -- --ci", ["packages/one: jest one a -- --ci"]],
    ["bun run -F @x/one test -- a", ["packages/one: jest one a"]],
    ["bun --silent --filter @x/one test", ["packages/one: jest one"]],
    ["bun run --filter '@x/*' --elide-lines 0 test", ["packages/one: jest one", "packages/two: jest two"]],
    ["bun run --filter @x/one --filter ./packages/two test", ["packages/one: jest one", "packages/two: jest two"]],
    ["bun run --filter nope --filter @x/one test", ["packages/one: jest one"]],
    ["cd packages/one && bun run --filter ../two test", ["packages/two: jest two"]],
    ["bun run --cwd packages --filter ./one test", ["packages/one: jest one"]],
    ["bun test --jsx-import-source ./jsx lib", [".: bun lib"]],
    ["npx playwright test a --shard=1/2", [".: playwright a"]],
    ["npx @playwright/test@1.60 test a", [".: playwright a"]],
  ])("%s", (run, expected) => {
    expect(calls(run)).toEqual(expected);
    expect(unclear(run)).toEqual([]);
  });

  describe("start-server-and-test", () => {
    const appRoot = repo({
      "package.json": { scripts: { start: "node server.js", api: "node api.js", test: "jest unit", "test:e2e": "playwright test e2e" } },
      "server.js": "",
      "api.js": "",
      "docs/readme.md": "",
    });
    const tracked = trackedFiles(appRoot);
    const files = new TrackedFiles(appRoot, tracked);
    const app = new Resolver(appRoot, new Packages(appRoot, tracked), [vitest, jest, playwright], files);
    const run = (command: string, folder = "."): { calls: string[]; unclear: string[] } => {
      const { calls, unclear } = app.resolve(command, path.join(appRoot, folder));
      return { calls: calls.map(({ call }) => [call.runner, ...call.args].join(" ")), unclear: unclear.map(({ problem }) => problem) };
    };

    it.each<[string, string[]]>([
      ["start-server-and-test start http://localhost:3000 test:e2e", ["playwright e2e"]],
      ["start-server-and-test start 3000 'jest a'", ["jest a"]],
      ["start-server-and-test start 3000 'npm test -- --shard=1/2 && jest b'", ["jest unit", "jest b"]],
      ["npx start-test start :3000 test:e2e", ["playwright e2e"]],
      ["server-test 'node server.js --port 3000' 'http-get://localhost:3000|4000' test:e2e", ["playwright e2e"]],
      ["start-server-and-test start tcp:3000 test:e2e", ["playwright e2e"]],
      ["start-server-and-test start $URL test:e2e", ["playwright e2e"]],
      ["start-server-and-test start 3000 api 4000 test:e2e", ["playwright e2e"]],
      ["start-server-and-test 3000", ["jest unit"]],
      ["start-server-and-test 3000 test:e2e", ["playwright e2e"]],
      ["start-server-and-test api 3000", ["jest unit"]],
      ["start-server-and-test --expect 204 start 3000 --proxy-host=x test:e2e", ["playwright e2e"]],
      ["start-server-and-test start 3000 \"'jest a'\"", ["jest a"]],
      ["start-server-and-test start 3000 \\'jest a\\'", ["jest a"]],
      ["start-server-and-test start 3000 \\'jest a", ["jest a"]],
      ["start-server-and-test 'jest server' 3000 test:e2e", ["jest server", "playwright e2e"]],
      ["start-server-and-test 'node server.js' 2021 'node api.js'", []],
    ])("%s", (command, expected) => {
      expect(run(command)).toEqual({ calls: expected, unclear: [] });
    });

    it.each([
      "start-server-and-test start test:e2e",
      "start-server-and-test start 3000 api test:e2e",
      "start-server-and-test 3000 4000",
      "start-server-and-test",
      "start-server-and-test --unknown start 3000 test:e2e",
      "start-server-and-test start 3000 test:e2e --expect",
      "start-server-and-test start 3000 $COMMAND",
      "cd $APP && start-server-and-test start 3000 test:e2e",
    ])("keeps %s unconfirmed", (command) => {
      const { calls, unclear } = run(command);
      expect(calls).toEqual([]);
      expect(unclear).toHaveLength(1);
    });

    it("reads script names only from the package.json in the same folder", () => {
      expect(run("start-server-and-test start 3000 test:e2e", "docs").calls).toEqual([]);
      expect(run("start-server-and-test start 3000 'jest a'", "docs").calls).toEqual(["jest a"]);
    });
  });

  it.each([
    "npm:missing:*",
    "npm:check:* --ci",
    "npm run check:*",
    "npm:test:* && jest c",
    "cd packages/one && npm run test:*",
    "npm:test:*(!a|b)",
    "deno:check:*",
  ])("keeps concurrently '%s' unconfirmed", (inner) => {
    const command = `concurrently '${inner}'`;
    expect(calls(command)).toEqual([]);
    expect(unclear(command)).toHaveLength(1);
  });

  it.each(["--unknown", "-kz", "--default-input-target --"])("keeps concurrently %s unconfirmed", (options) => {
    const command = `concurrently ${options} jest`;
    expect(calls(command)).toEqual([]);
    expect(unclear(command)).toHaveLength(1);
  });

  it.each<[string, string[]]>([
    ["echo $(npx jest a)", [".: jest a"]],
    ["if [[ -n $X && ( $Y == jest || a < b ) ]]; then jest a; fi", [".: jest a"]],
    ["(( n > 1 )) && jest a", [".: jest a"]],
    ["case $X in\n  test-*) jest a ;;\n  *) jest b ;;\nesac", [".: jest a", ".: jest b"]],
    ["case $X in a|test-b) jest a;; (c | d)\n jest b;; esac; jest c", [".: jest a", ".: jest b", ".: jest c"]],
    ["env -u TOKEN A=1 jest a", [".: jest a"]],
    ["test_it() {\n  jest a\n}\ntest_it", [".: jest a"]],
    ["function test_it {\n  jest a\n}\ntest_it x", [".: jest a"]],
    ['ARGS=(\n  --ci # why\n  "a b"\n)\njest "${ARGS[@]}" c', [".: jest --ci a b c"]],
    ["X=$(cat <<<\"it's\"); jest a", [".: jest a"]],
    ["jest lib/**/*.test.mjs", [".: jest lib/**/*.test.mjs"]],
    ["jest ./lib/*.test.mjs", [".: jest lib/a.test.mjs"]],
    ["shopt -s globstar\njest lib/**/*.test.mjs", [".: jest lib/a.test.mjs lib/deep/er/b.test.mjs"]],
    ["jest 'lib/**/*.test.mjs'", [".: jest lib/**/*.test.mjs"]],
    ["node --import tsx --test --test-reporter spec lib/a.test.mjs", [".: node lib/a.test.mjs"]],
    ["node spawns-git.mjs --flag -- npx jest a", [".: jest a"]],
    ["timeout -k 5 10m jest a", [".: jest a"]],
    ["cd $GITHUB_WORKSPACE/packages/one && jest", ["packages/one: jest"]],
    ["bash <<'X'\ncd packages/one\nnpx jest a\nX\njest b", ["packages/one: jest a", ".: jest b"]],
    ["sudo bash -eo pipefail <<X | tee log\njest a\nX", [".: jest a"]],
    ["cat <<X | sh -s -- arg\njest a\nX", [".: jest a"]],
  ])("reads shell syntax: %s", (run, expected) => {
    expect(calls(run)).toEqual(expected);
    expect(unclear(run)).toEqual([]);
  });

  it.each<[string, string[]]>([
    ['$env:CI = "1"\nnpx jest a', [".: jest a"]],
    ['if (Test-Path "test") { npx jest a } else { Write-Host "no tests; npx jest b" }', [".: jest a"]],
    ["$out = npx jest a `\n  b\nif ($LASTEXITCODE -ne 0) { throw 'tests failed' }", [".: jest a b"]],
    ["Set-Location packages\\one\nnpx jest", ["packages/one: jest"]],
    ["# npx jest no\n<# npx jest no #>\n@'\nnpx jest no\n'@ | Set-Content x\n& npx jest a 2>&1 | Out-Null", [".: jest a"]],
    ["foreach ($t in @('a', 'b')) { Write-Host $t }", []],
  ])("reads PowerShell: %s", (run, expected) => {
    expect(calls(run, {}, "pwsh")).toEqual(expected);
    expect(unclear(run, "pwsh")).toEqual([]);
  });

  it("uses known variables", () => {
    expect(calls("jest $ARGS", { ARGS: "a b" })).toEqual([".: jest a b"]);
    expect(calls("export D=a; jest $D")).toEqual([".: jest a"]);
  });

  it("passes the environment on", () => {
    const [found] = resolver.resolve("A=1 jest", root, { env: { B: "2", C: "${{ secrets.C }}" } }).calls;
    expect(found?.call.env).toEqual({ A: "1", B: "2" });
  });
});

describe("yarn workspaces foreach without a known Yarn version", () => {
  // Yarn 3 compares patterns with names only, so `--exclude packages/one` leaves out nothing there.
  const root = repo({
    "package.json": { workspaces: ["packages/*"] },
    "packages/one/package.json": { name: "@x/one", scripts: { test: "jest one" } },
  });
  const tracked = trackedFiles(root);
  const resolver = new Resolver(root, new Packages(root, tracked), [jest], new TrackedFiles(root, tracked));

  it.each([
    ["--exclude packages/one", 0, 1],
    ["--include './packages/*'", 0, 1],
    ["--exclude .", 0, 1],
    ["--include '@x/*'", 1, 0],
  ])("%s", (flags, calls, unclear) => {
    const result = resolver.resolve(`yarn workspaces foreach -A ${flags} run test`, root);
    expect([result.calls.length, result.unclear.length]).toEqual([calls, unclear]);
  });
});

describe("commands that are unclear", () => {
  it.each([
    "npx turbo run test",
    "nx affected -t lint test",
    "make",
    "npx cypress run",
    "npx playwright $COMMAND",
    "npx playwright test --project=$BROWSER",
    "node tests.js",
    "jest ${{ inputs.path }}",
    "jest $UNKNOWN",
    "cd $DIR && jest",
    "$RUNNER test",
    "npm run missing",
    "dotenvx run -f .env.ci --",
    "dotenvx -l debug run -- npm test",
    "dotenvx $OPTS -- npx jest a",
    "env-cmd --unknown jest a",
    "env-cmd -e test production jest a",
    "env-cmd -e test npm test -- --ci",
    "env-cmd -e test npm run test -- unit",
    "env-cmd -e test jest -- --ci",
    "dotenv -f .env.ci jest a",
    "node --run missing",
    "node --title t --run test",
    "node --disable-warning DEP0040 --run test",
    "node --dns-result-order ipv4first --run test",
    "node --unknown-option --run=test",
    "node -- --run test",
    "pnpm --filter '...[origin/main]' test",
    "yarn workspaces foreach -A --from packages/one run test",
    "yarn workspaces foreach -A --since main run test",
    "yarn workspaces foreach -R run test",
    "yarn workspaces foreach -Rpt run test",
    "yarn workspaces foreach --recursive run test",
    "cd packages/one && yarn workspaces foreach -p run test",
    "cd packages/one && yarn workspaces foreach -W run test",
    "yarn workspaces foreach -A --include two run test",
    "yarn workspaces foreach -A --exclude packages/one/ run test",
    "yarn workspaces foreach -A --include '!@x/one' run test",
    "jest --findRelatedTests a.js",
    "some-test-tool",
    "node indirect.mjs",
    "node imports-test.mjs",
    "bash $DIR/calls.sh",
    "./args.sh unit",
    "bash ./args.sh -c unrelated",
    "bash -o unknown ./calls.sh",
    "bash branch.sh",
    "bash -e branch.sh",
    "sh function.sh",
    "npm run cycle",
    "bash -O globstar globs.sh",
    "./globstar.sh",
    "zsh globs.sh",
    "./zsh.sh",
    "./group.sh",
    "./find.sh",
    "bash +x args.sh",
    "./conditional.sh",
    "./dynamic.sh",
    "./other.sh",
    "docker run image npm test",
    'if x; then T=a; else T=b; fi\njest $T',
    "A=(a)\nA+=(b)\njest ${A[@]}",
    "echo $(npx jest",
    "bun test --changed",
    "bun test --files-from list.txt",
    "bun test --config=other.toml",
    "bun test --environment jsdom",
    "bun test --new-option a",
    "bun test $FILES",
    "bun test --cwd $DIR",
    "bun --config=other.toml test",
    "bun --filter '*' test",
    "bun run --filter '*' test",
    "bun --filter=@x/one test",
    "bun run --filter '!@x/one' test",
    "bun run --filter '{@x/one,@x/two}' test",
    "bun run --filter '@x/one...' test",
    "bun run --filter skip test",
    "bun run --filter one test",
    "bun run --filter $PACKAGE test",
    "bun run --workspaces test",
    "bun run --filter @x/one test:missing",
    "cd $DIR && bun run --filter @x/one test",
    "bun --filter root all",
    "bun --filter '*' 'test*'",
    "deno task test",
    "vp run test",
    "vp test related src/index.ts",
    "vp test doctor",
    "vp test --project node run",
    "vp test --project node related src/index.ts",
    "vp test --project $PROJECT",
    "git diff --name-only | xargs npx jest",
    "ls | xargs -0n 1 -P 4 --max-procs 2 npx jest",
    "trap 'cd packages/one && npm test' EXIT",
    "source ./calls.sh",
    ". calls.sh",
    "source $DIR/checks.sh",
    "cd $DIR && . ./checks.sh",
    ". ./functions.sh; verify",
    ". ./missing-tests.sh",
    "cd $DIR && ./checks.sh",
    "cd $DIR && bash ../tools/checks.sh",
    "cd $DIR && node run.mjs",
    "find . -name '*.test.js' -exec npx jest {} +",
    "find . -name '*.test.js' -print -exec node {} \\;",
    "find . -type f -exec chmod +x {} \\; -execdir sh -c 'npx jest \"$1\"' _ {} \\;",
    "ls lib | xargs -n1 node",
    "ls lib | xargs -I {} node lib/{}",
    "ssh host 'cd app && npm test'",
    "retry 3 npx jest",
    "retry --verbose -- jest",
    "dbus-run-session -- npx jest",
    "su node -c 'npx jest'",
    "./retry.sh npm test",
    "bash retry.sh npm test",
    "mise run test",
    "mise exec node@22",
    "mise exec -C $DIR -- npx jest",
    "mise -qC packages/one exec -- npx jest",
    "mise test",
    "volta run --unknown npx jest a",
    "volta --unknown run npx jest a",
    "volta run --node",
    "volta run",
    "fnm exec --using",
    "fnm exec",
    "fnm exec --unknown npx jest a",
    "percy exec npx jest a",
    "percy exec --parallel -c x.yml npx jest a",
    "percy exec yarn test -- --ci",
    "bash < branch.sh",
    "cat branch.sh | bash",
    "cat plain.sh branch.sh | bash",
    "bash < $FILE",
    "git bisect run npx jest a",
    "git -C . bisect run sh -c 'npm ci && npm test'",
    "git bisect run ./branch.sh",
  ])("%s", (run) => {
    expect(calls(run)).toEqual([]);
    expect(unclear(run)).toHaveLength(1);
  });
});

describe("commands that are unrelated", () => {
  it.each([
    "dotenvx get NODE_ENV",
    "dotenvx get $KEY",
    "dotenvx set NODE_ENV test",
    "dotenvx encrypt",
  ])("%s", (run) => {
    expect(calls(run)).toEqual([]);
    expect(unclear(run)).toEqual([]);
  });

  it.each(["bun --filter root build", "bun run --filter=root build", "bun --cwd=packages/one install", "bun test --help", "volta list", "fnm install 22", "fnm use 22", "fnm env --use-on-cd", "volta run --node 22 npx tsc", "mise install", "mise install node@22", "mise exec -- npx tsc", "percy exec", "percy upload", "percy exec npx tsc", "percy exec:start", "percy snapshot ./test", "npx turbo run build lint --filter web", "yarn workspaces foreach -R run build", "npx playwright install --with-deps", "npx playwright merge-reports --reporter html ./all", "node build.js", "pnpm install", "node reads-tests.mjs", "node spawns-git.mjs", "bash plain.sh", "./deploy.sh", "bash -e deploy.sh", "bash -o posix deploy.sh", "./loop.sh", "./missing.sh", "python tool.py", "python -m pytest tests", "docker rm test-db", "npx tsc", "npx orphan-tests --format github", "echo $(pnpm store path)", "npm run missing --if-present", "npm clean-install", "npm stage publish test.tgz", "bun commented.js", "bun run build.js", "deno publish", "vp lint test", "pnpm --filter ${{ x }} run build", "ls | xargs -I {} rm test/{}", "trap 'rm -rf \"$TMP\"' EXIT", "trap - EXIT", "bash <<X\necho jest\nX", "bash build.sh <<X\njest\nX", "bash -n calls.sh", "bash -n < calls.sh", "bash < plain.sh", "bash plain.sh < calls.sh", "cat calls.sh", "cat calls.sh; bash", "cat calls.sh | grep x", "cat plain.sh deploy.sh | bash", "bash < /dev/null", "while read x; do echo $x; done < calls.sh", "curl -fsSL https://example.com/install.sh | bash", "git bisect start", "git bisect run npx tsc", "source venv/bin/activate", '. "$HOME/.cargo/env"', "source $NVM_DIR/nvm.sh", "source ./env.sh", "source .env.test", "source .env.missing.test", 'source "$GITHUB_ENV"', "source <(kubectl completion bash)", "command -v jest", "command git push", "cd $DIR && ./build.sh", "cd $DIR && ./configure", "find dist -name '*.map' -delete", "find . -name '*.sh' -exec bash -n {} \\;", "find . -name '*.test.js' -exec grep x {} +", "find . -name '*.js' -exec node --check {} \\;", "ls | xargs", "ls | xargs -n1 bash -n", "ls | xargs -I {} sh -c 'mv {} {}.bak'", "ssh host 'npm ci && pm2 restart app'", 'eval "$(ssh-agent -s)"', "retry 3 npm ci", "./retry.sh npm ci", "volta install node", "some-tool --config jest.config.js", "python tool.py --lang jest --out x", "nice -n 19 node build.js", "sudo -u node npm ci"])(
    "%s",
    (run) => {
      expect(calls(run)).toEqual([]);
      expect(unclear(run)).toEqual([]);
    },
  );
});

it("keeps changes to the shell script environment local", () => {
  const resolved = resolver.resolve("./scoped.sh; jest", root, { env: { FLAVOR: "outer" } });
  expect(resolved.calls.map(({ call }) => call.env?.FLAVOR)).toEqual(["inner", "outer"]);
});

it("keeps paths absolute", () => {
  const [found] = resolver.resolve("cd packages/one && jest", root).calls;
  expect(path.isAbsolute(found!.call.cwd)).toBe(true);
});

describe("bun --filter and pre and post scripts", () => {
  const root = repo({
    "package.json": { workspaces: ["packages/*"] },
    "packages/full/package.json": { name: "full", scripts: { pretest: "jest before", test: "jest main" } },
    "packages/loose/package.json": { name: "loose", scripts: { pretest: "jest loose" } },
    "packages/unnamed/package.json": { scripts: { test: "jest unnamed" } },
  });
  const tracked = trackedFiles(root);
  const resolver = new Resolver(root, new Packages(root, tracked), [jest], new TrackedFiles(root, tracked));

  it("passes arguments to the pre script too", () => {
    const { calls, unclear } = resolver.resolve("bun run --filter full test --ci", root);
    expect(calls.map(({ call }) => call.args)).toEqual([["before", "--ci"], ["main", "--ci"]]);
    expect(unclear).toEqual([]);
  });

  it("does not guess when a package only has the pre script", () => {
    expect(resolver.resolve("bun run --filter '*' test", root).unclear).toHaveLength(1);
  });

  it("finds a package without a name by its folder", () => {
    expect(resolver.resolve("bun run --filter ./packages/unnamed test", root).calls).toHaveLength(1);
  });
});
