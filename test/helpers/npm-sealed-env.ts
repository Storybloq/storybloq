/**
 * The whole environment of a test's `npm` or `npx` child (T-577 B): `parent` and `extra` without any npm_config_*
 * variable, then npm's own state: its cache, user and global config and logs in a fresh temp directory, offline, no
 * update notifier. So the child writes no cache, debug log or update-check stamp to the developer's ~/.npm.
 *
 * npm reads npm_config_* in any letter case and takes the last one, so an inherited NPM_CONFIG_CACHE beside the
 * sealed npm_config_cache could win: all of them are dropped. Pass `env` on as it is; joining it with process.env
 * again would undo that. Synchronous, for call sites that spawn synchronously; the caller removes the directory with
 * the returned `cleanup` (in a finally).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function npmSealedEnv(extra: Readonly<Record<string, string>> = {}, parent: NodeJS.ProcessEnv = process.env): { readonly env: NodeJS.ProcessEnv; readonly cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "npm-sealed-"));
  return {
    env: {
      ...Object.fromEntries(Object.entries({ ...parent, ...extra }).filter(([name]) => !/^npm_config_/i.test(name))),
      npm_config_cache: join(root, "cache"),
      npm_config_userconfig: join(root, "npmrc"),
      npm_config_globalconfig: join(root, "npmrc-global"),
      npm_config_logs_dir: join(root, "logs"),
      npm_config_offline: "true",
      npm_config_update_notifier: "false",
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
