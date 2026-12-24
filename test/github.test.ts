import path from "node:path";
import { expect, it } from "vitest";
import { trackedFiles } from "../src/candidates.js";
import { combinations, githubActions, triggerOf } from "../src/ci/github.js";
import { relative } from "../src/paths.js";
import { CI, repo, type Files } from "./fixture.js";

async function collect(files: Files) {
  const root = repo(files);
  const commands = await githubActions.collect({ root, trackedFiles: trackedFiles(root) });
  return commands.map(({ cwd, ...rest }) => ({ ...rest, cwd: relative(root, cwd) }));
}

it.each([
  ["push", "automatic"],
  [["workflow_dispatch"], "manual"],
  [{ workflow_dispatch: null, schedule: [] }, "automatic"],
  [{ workflow_call: null }, undefined],
  [{ workflow_call: null, workflow_dispatch: null }, "manual"],
])("trigger of %j", (on, expected) => expect(triggerOf(on)).toBe(expected));

it("follows GitHub's matrix rules", () => {
  expect(
    combinations({ a: [1, 2], b: ["x"], exclude: [{ a: 2 }], include: [{ a: 1, c: 3 }, { a: 9 }] }),
  ).toEqual([{ a: 1, b: "x", c: 3 }, { a: 9 }]);
  expect(combinations({ include: [{ a: 1 }, { a: 2 }] })).toEqual([{ a: 1 }, { a: 2 }]);
  expect(combinations({ a: "${{ fromJSON(x) }}" })).toEqual([{}]);
});

it("reads folders, env, matrix values, conditions and lines", async () => {
  const commands = await collect({
    [CI]: `on: push
env: { A: 1 }
defaults: { run: { working-directory: web } }
jobs:
  t:
    if: github.ref == 'x'
    strategy: { matrix: { dir: [p, q] } }
    env: { B: "\${{ matrix.dir }}" }
    steps:
      - run: one
      - run: two
        working-directory: \${{ matrix.dir }}
      - run: three
        if: false
      - run: four
        working-directory: \${{ inputs.unknown }}
`,
  });
  expect(commands.slice(0, 4)).toEqual([
    { run: "one", cwd: "web", trigger: "automatic", env: { A: "1", B: "p" }, source: { file: CI, line: 10, label: "job t" }, condition: "github.ref == 'x'" },
    expect.objectContaining({ run: "two", cwd: "p" }),
    expect.objectContaining({ run: "three", trigger: "never" }),
    expect.objectContaining({ run: "four", cwd: ".", cwdUnknown: true }),
  ]);
  expect(commands[5]).toMatchObject({ run: "two", cwd: "q" });
});

it("follows local workflows and actions, and doubts remote workflows", async () => {
  const commands = await collect({
    [CI]: `on: workflow_dispatch
jobs:
  a: { uses: ./.github/workflows/called.yml, with: { dir: api } }
  b: { uses: org/repo/.github/workflows/x.yml@v1 }
  c:
    steps:
      - uses: actions/checkout@v4
      - uses: ./.github/actions/go
        with: { what: hello }
      - uses: nick-fields/retry@v3
        with: { command: retried }
`,
    ".github/workflows/called.yml": `on: { workflow_call: { inputs: { dir: { type: string }, mode: { default: fast } } } }
jobs: { x: { steps: [ { run: "go \${{ inputs.dir }} \${{ inputs.mode }}" } ] } }
`,
    ".github/actions/go/action.yml": `runs: { using: composite, steps: [ { run: "say \${{ inputs.what }}", shell: bash } ] }
inputs: { what: {} }
`,
  });
  expect(commands.map(({ run, trigger, problem }) => [run, trigger, Boolean(problem)])).toEqual([
    ["go api fast", "manual", false],
    ["org/repo/.github/workflows/x.yml@v1", "manual", true],
    ["say hello", "manual", false],
    ["retried", "manual", false],
  ]);
  expect(path.posix.dirname(commands[2]!.source.file)).toBe(".github/actions/go");
});
