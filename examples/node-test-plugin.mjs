// A sample runner plugin for Node's built-in test runner.
// It supports commands that name their files: `node --test "test/**/*.test.js"`.
import { existsSync, globSync, statSync } from "node:fs";
import path from "node:path";

/** @type {import("orphan-tests").RunnerPlugin} */
const nodeTest = {
  name: "node-test",

  parse([program, ...args], cwd) {
    if (program !== "node" || !args.includes("--test")) return null;
    const files = args.filter((word) => !word.startsWith("-"));
    if (!files.length) {
      return { runner: "node-test", cwd, args: [], problem: "node --test without file names is not supported" };
    }
    return { runner: "node-test", cwd, args: files };
  },

  async listFiles({ cwd, args }) {
    return args
      .flatMap((pattern) => (existsSync(path.resolve(cwd, pattern)) ? [pattern] : globSync(pattern, { cwd })))
      .map((file) => path.resolve(cwd, file))
      .filter((file) => statSync(file).isFile());
  },
};

export default { runners: [nodeTest] };
