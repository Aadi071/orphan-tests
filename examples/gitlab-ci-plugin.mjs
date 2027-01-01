// A single-file GitLab CI reader. Never execute repository scripts.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";

const file = ".gitlab-ci.yml";
const reserved = new Set(["stages", "default", "variables", "include", "workflow", "image",
  "services", "before_script", "after_script", "cache", "spec"]);
const mapping = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function variables(values = {}) {
  if (!mapping(values)) throw new Error("Unsupported variables");
  return Object.fromEntries(Object.entries(values).map(([key, value]) => {
    if (!["string", "number", "boolean"].includes(typeof value)) throw new Error("Dynamic variable " + key);
    return [key, String(value)];
  }));
}

// GitLab merges maps in parent order but replaces script arrays.
function resolve(data, name, stack = [], cache = new Map()) {
  if (stack.includes(name) || stack.length > 11) throw new Error("Invalid extends chain");
  if (cache.has(name)) return cache.get(name);
  const job = Object.hasOwn(data, name) && data[name];
  if (!mapping(job)) throw new Error("Unknown job " + name);
  const merged = Object.create(null);
  for (const parent of [job.extends ?? []].flat()) {
    if (typeof parent !== "string") throw new Error("Invalid extends");
    const base = resolve(data, parent, [...stack, name], cache);
    const env = { ...merged.variables, ...base.variables };
    Object.assign(merged, base, { variables: env });
  }
  const resolved = { ...merged, ...job, variables: { ...merged.variables, ...variables(job.variables) } };
  cache.set(name, resolved);
  return resolved;
}

async function collect({ root, trackedFiles }) {
  if (!trackedFiles.includes(file)) return [];
  const commands = [];
  const problem = (label, reason) => commands.push({
    run: "", cwd: root, trigger: "automatic", source: { file, label }, problem: reason,
  });

  try {
    const doc = parseDocument(await readFile(path.join(root, file), "utf8"));
    if (doc.errors.length || doc.warnings.length) throw new Error("Unsupported GitLab YAML");
    const data = doc.toJS();
    if (!mapping(data)) throw new Error("Expected a job mapping");
    if (data.default?.hooks || "include" in data || "workflow" in data || "spec" in data) {
      problem(file, "Includes, workflow conditions and inputs are not resolved");
    }
    for (const name of Object.keys(data)) {
      if (reserved.has(name) || name.startsWith(".")) continue;
      try {
        const job = resolve(data, name);
        for (const key of ["rules", "only", "except", "inherit", "trigger", "parallel", "hooks"]) {
          if (key in job) throw new Error("Unsupported job option " + key);
        }
        const env = { ...variables(data.variables), ...job.variables };
        const trigger = job.when === "manual" ? "manual" : job.when === "never" ? "never" : "automatic";
        if (!["manual", "never", "on_success", "always"].includes(job.when ?? "on_success")) {
          throw new Error("Unsupported when condition");
        }
        const lines = (key) => {
          const value = key in job ? job[key] : data.default?.[key] ?? data[key];
          if (value === undefined && key !== "script") return [];
          const list = [value].flat(10);
          if (list.some((line) => typeof line !== "string")) throw new Error("Unreadable " + key);
          return list;
        };
        // before_script shares the job shell. after_script starts in a fresh shell.
        for (const group of [[...lines("before_script"), ...lines("script")], lines("after_script")]) {
          if (group.length) commands.push({
            run: group.join("\n"), cwd: root, trigger, env, source: { file, label: "job " + name },
          });
        }
      } catch (error) {
        problem(name, error.message);
      }
    }
  } catch (error) {
    problem(file, error.message);
  }
  return commands;
}

export default { ci: [{ name: "gitlab", collect }] };
