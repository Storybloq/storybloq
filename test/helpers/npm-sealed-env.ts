/**
 * npm's own state for a test's `npm` or `npx` child (T-577 B): its cache, user and global config in a fresh temp
 * directory, offline, no update notifier, so the child writes no cache, debug log or update-check stamp to the
 * developer's ~/.npm. Synchronous, for call sites that spawn synchronously; the caller removes the directory with
 * the returned `cleanup` (in a finally).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function npmSealedConfig(): { readonly env: Record<string, string>; readonly cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "npm-sealed-"));
  return {
    env: {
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
