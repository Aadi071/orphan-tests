import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { mocha } from "../src/runners/mocha.js";
import { repo } from "./fixture.js";

describe("mocha runner", () => {
  it.each(["cjs", "js"])("collects files using .%s CLI modules without executing tests", async (extension) => {
    const dir = repo({
      "node_modules/mocha/package.json": {
        version: extension === "cjs" ? "12.0.3" : "10.0.0",
        bin: { mocha: "bin/mocha.js" },
      },
      [`node_modules/mocha/lib/cli/options.${extension}`]:
        'exports.loadOptions = (args) => ({ _: args });',
      [`node_modules/mocha/lib/cli/collect-files.${extension}`]:
        'module.exports = ({ spec }) => ({ files: spec });',
      "test/example.cjs": 'require("node:fs").writeFileSync("marker", ""); throw new Error("test file executed");',
    });
    expect(await mocha.listFiles({ runner: "mocha", cwd: dir, args: ["test/example.cjs"] })).toEqual([
      path.join(dir, "test/example.cjs"),
    ]);
    expect(existsSync(path.join(dir, "marker"))).toBe(false);
  });

  it("ignores non-mocha commands", () => {
    expect(mocha.parse(["jest"], "/repo")).toBeNull();
    expect(mocha.parse(["vitest", "run"], "/repo")).toBeNull();
  });

  it("recognizes mocha and _mocha and strips run-only flags", () => {
    expect(mocha.parse(["mocha", "--reporter", "spec", "--watch", "--timeout=5000", "test/**/*.spec.js"], "/repo")).toEqual({
      runner: "mocha",
      cwd: "/repo",
      args: ["test/**/*.spec.js"],
    });
    expect(mocha.parse(["_mocha", "--bail", "--spec", "test/a.js", "--recursive"], "/repo")).toEqual({
      runner: "mocha",
      cwd: "/repo",
      args: ["--spec", "test/a.js", "--recursive"],
    });
  });

  it("marks info flags as runsNothing", () => {
    for (const flag of ["--version", "-V", "--help", "-h", "--list-reporters", "--list-interfaces"]) {
      expect(mocha.parse(["mocha", flag], "/repo")).toEqual({
        runner: "mocha",
        cwd: "/repo",
        args: [],
        runsNothing: true,
      });
    }
  });
});
