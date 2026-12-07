/**
 * ISS-1484 (a): an advisory check of the federation node registry (the
 * orchestrator's `config.nodes`) against the filesystem. It never reads a
 * file inside a node: the node's `.story` and `.story/config.json` are only
 * classified by lstat, which never follows a symlink, and `.git` is only
 * lstat-ed. Findings are advice (warning, or info for the budget line), never
 * errors, and a command is offered only for a key the CLI itself accepts.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { resolveNodePath, type ResolvedNode } from "../federation/resolver.js";
import { NodeNameSchema, PathSafetySchema } from "../models/federation-config.js";
import { sanitizeDisplayText } from "./display-text.js";
import { shellQuote } from "./duet-spawn.js";

export const NODE_REGISTRY_BUDGET = 200;
const TEXT_MAX = 200;

export interface NodeRegistryFinding {
  readonly code: string;
  readonly level: "warning" | "info";
  readonly node: string | null;
  /** What is wrong, without the fix; `fix` says what to do. */
  readonly message: string;
  /** The command as argv, when one is offered; otherwise null and `fix` is a hand step. */
  readonly command: readonly string[] | null;
  readonly fix: string;
}

type Kind = "absent" | "dir" | "file" | "symlink" | "other" | { error: string };

export interface NodeRegistryDeps {
  readonly resolve: (rawPath: string, orchestratorRoot: string) => ResolvedNode;
  readonly lstat: (path: string) => Kind;
}

function lstatKind(path: string): Kind {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return "symlink";
    if (st.isDirectory()) return "dir";
    if (st.isFile()) return "file";
    return "other";
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    return code === "ENOENT" ? "absent" : { error: code ?? "unknown error" };
  }
}

export const defaultNodeRegistryDeps: NodeRegistryDeps = { resolve: resolveNodePath, lstat: lstatKind };

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const show = (s: string) => sanitizeDisplayText(s, TEXT_MAX);
const kindText = (k: Kind) => (typeof k === "object" ? k.error : k === "other" ? "not a file or directory" : `a ${k === "dir" ? "directory" : k}`);

export function renderCommand(argv: readonly string[]): string {
  return argv.map(shellQuote).join(" ");
}

export function nodeRegistryFindings(
  root: string,
  config: Record<string, unknown>,
  deps: NodeRegistryDeps = defaultNodeRegistryDeps,
): NodeRegistryFinding[] {
  if (config.type !== "orchestrator" || !isPlainObject(config.nodes)) return [];
  const keys = Object.keys(config.nodes);
  const findings: NodeRegistryFinding[] = [];
  for (const key of keys.slice(0, NODE_REGISTRY_BUDGET)) {
    try {
      const f = checkNode(root, key, config.nodes[key], deps);
      if (f) findings.push(f);
    } catch (err: unknown) {
      const code = (err as { code?: string } | null)?.code ?? (err instanceof Error ? err.name : "error");
      findings.push(finding(key, "node_check_failed", `could not be checked (${show(String(code))})`, null, "check the entry in .story/config.json by hand"));
    }
  }
  if (keys.length > NODE_REGISTRY_BUDGET) {
    findings.push({
      code: "node_scan_incomplete", level: "info", node: null, command: null, fix: "none needed",
      message: `${keys.length} registered nodes; checked the first ${NODE_REGISTRY_BUDGET}, the rest were not checked.`,
    });
  }
  return findings;
}

function finding(key: string, code: string, what: string, argv: readonly string[] | null, handFix: string): NodeRegistryFinding {
  // A command is offered only for a key the CLI accepts; anything else is a hand edit.
  const command = argv !== null && NodeNameSchema.safeParse(key).success ? argv : null;
  const fix = command !== null
    ? handFix.replace("{cmd}", renderCommand(command))
    : argv !== null
      ? "edit `nodes` in .story/config.json by hand (this key is not a valid node name)"
      : handFix;
  return { code, level: "warning", node: key, command, fix, message: `node ${show(JSON.stringify(key))}: ${what}.` };
}

function checkNode(root: string, key: string, entry: unknown, deps: NodeRegistryDeps): NodeRegistryFinding | null {
  const path = isPlainObject(entry) ? entry.path : undefined;
  if (typeof path !== "string" || path.trim() === "" || !PathSafetySchema.safeParse(path).success) {
    return finding(key, "node_entry_invalid", "its registry entry is not an object with a valid path", null, "edit this entry under `nodes` in .story/config.json by hand");
  }
  const updatePath = ["storybloq", "node", "update", key, "--path"];
  const pathFix = "restore the checkout, or correct the path: {cmd} <new path>";
  const resolved = deps.resolve(path, root);
  // The resolver's config-missing variant still located the checkout: go on.
  if (!resolved.resolved && resolved.absolutePath === undefined) {
    if (resolved.reason === "path does not exist") {
      return finding(key, "node_path_missing", `its path ${show(path)} does not exist`, updatePath, pathFix);
    }
    return finding(key, "node_path_unreadable", `its path ${show(path)} cannot be used (${show(resolved.reason)})`, updatePath, pathFix);
  }
  const nodeRoot = resolved.absolutePath!;
  if (deps.lstat(join(nodeRoot, ".git")) === "absent") {
    return finding(key, "node_not_git", `its path ${show(nodeRoot)} is not a git checkout`, updatePath, "point the registry at the git checkout: {cmd} <new path>");
  }
  const absentFix = `run \`storybloq init\` in ${show(nodeRoot)}`;
  const steps: [string, "dir" | "file"][] = [[".story", "dir"], [join(".story", "config.json"), "file"]];
  for (const [rel, want] of steps) {
    const kind = deps.lstat(join(nodeRoot, rel));
    if (kind === "absent") return finding(key, "node_config_absent", `it has no ${rel}`, null, absentFix);
    if (typeof kind === "object") return finding(key, "node_config_unreadable", `its ${rel} cannot be inspected (${show(kind.error)})`, null, `inspect ${show(join(nodeRoot, rel))} by hand`);
    if (kind !== want) return finding(key, "node_config_malformed", `its ${rel} is ${kindText(kind)}, not a ${want === "dir" ? "directory" : "regular file"}`, null, `inspect ${show(join(nodeRoot, rel))} by hand`);
  }
  return null;
}
