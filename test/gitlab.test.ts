import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { check, jestFile } from "./fixture.js";

async function gitlab(yaml: string) {
  return check({
    "package.json": {},
    "a/a.test.js": jestFile,
    "b/b.test.js": jestFile,
    ".gitlab-ci.yml": yaml,
    "plugin.mjs": readFileSync(new URL("../examples/gitlab-ci-plugin.mjs", import.meta.url), "utf8"),
    "orphan-tests.config.json": { plugins: ["./plugin.mjs"] },
  });
}

it("reads scripts and default hooks through the configured plugin", async () => {
  const { status } = await gitlab(`
default:
  before_script: echo ready
  after_script: npx jest b/b
test:
  script: [npx jest a/a]
`);
  expect(status).toEqual({ "a/a.test.js": "runs", "b/b.test.js": "runs" });
});

it("inherits manual jobs and expands variables with job overrides", async () => {
  const { status } = await gitlab(`
variables:
  SUITE: b/b
.base:
  when: manual
  script: npx jest $SUITE
test:
  extends: .base
  variables:
    SUITE: a/a
`);
  expect(status).toEqual({ "a/a.test.js": "manual-only", "b/b.test.js": "never-runs" });
});

it.each(["include: remote.yml", "test: { extends: .missing }", "test: { extends: test }"])(
  "leaves unresolved jobs unconfirmed for %s",
  async (yaml) => {
    const { status } = await gitlab(yaml);
    expect(status["a/a.test.js"]).toBe("unconfirmed");
  },
);
