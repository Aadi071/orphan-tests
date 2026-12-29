import { describe, expect, it } from "vitest";
import { mocha } from "../src/runners/mocha.js";

describe("mocha runner", () => {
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
