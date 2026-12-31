import { describe, expect, it } from "vitest";
import { mentionsRunner } from "../src/scripts.js";

describe("text that names a test runner", () => {
  it.each([
    "npx vitest run",
    "spawn('npx', ['vitest'])",
    "spawnSync('pnpm', [\n  'run',\n  'test',\n])",
    "spawn('npm.cmd', ['test'])",
    "npx vitest run --config vitest.config.ts",
    "node node_modules/vitest/vitest.mjs run",
    "./node_modules/.bin/turbo run build test",
    "node --test",
    "node --test=true a.js",
    "['--test', 'a.js']",
    "(cd web && npx jest)",
    "(jest)",
    "npx jest | tee log",
    "npx jest|tee log",
    "npm-run-all test:*",
    "(jest|tee log)",
    "$(mocha|wc -l)",
    "(npm run build||jest)",
    "node .yarn/releases/yarn-4.1.0.cjs test",
    "node node_modules/npm/bin/npm-cli.js run test",
    "node scripts/turbo-local.mjs test",
    '"$PLAYWRIGHT_BIN" test --config x.ts',
    '"${PLAYWRIGHT_BIN}" test',
    '"$VITEST_BIN" run',
    "spawn(jestBin, ['a.js'])",
    "spawn(npmCmd, ['run', 'test'])",
    '"$PNPM_BIN" run test:unit',
    "['vitest.config.real.mts']",
    "['node', '--test-name-pattern=x', file]",
    "node --test-reporter=tap a.js",
    "playwright', 'test'",
    "/^npm /.test(line) && run('npm test')",
  ])("yes: %s", (text) => {
    expect(mentionsRunner(text)).toBe(true);
  });

  it.each([
    "/^(node|pnpm|npx) /.test(line)",
    "/^(?:npm|yarn|bun)\\s+\\S/.test(q)",
    "/vitest\\.config\\.storybook\\.mts$/",
    "/(?:^|\\/)(?:vitest|jest)\\.(?:config|setup)\\.ts$/",
    "/(tsconfig|vitest|vercel)\\.json/",
    "/\\b(vitest|coverage)\\b/",
    "parser.add_argument('--test-lanes')",
    '"$PLAYWRIGHT_BROWSERS_PATH" "$VITEST_SHARD"',
    "'npm-publish.yml', 'e2e-test.yml'",
    "/^apps\\/should-i-make\\/public\\//, /^web\\/tests\\//",
    "['pnpm-lock.yaml', 'nx.json', 'tests/a.txt']",
  ])("no: %s", (text) => {
    expect(mentionsRunner(text)).toBe(false);
  });
});
