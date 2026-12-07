/**
 * ISS-1427 C3: a pen following duet-mode.md is told about `commit: true`
 * before the text reaches any git command, and the first owner-owed decision
 * in the pen path names checkpoints. Both sentences are pinned in place, so a
 * later edit that moves or drops one fails here.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const text = readFileSync(join(__dirname, "..", "..", "src", "skill", "duet-mode.md"), "utf-8");

export const COMMIT_CUE = "File with `commit: true` (pen seat; never pushes); publish with `storybloq land`.";
export const CHECKPOINT_CUE = "An owner question is a checkpoint, not prose; `storybloq watch` lists what is owed.";

describe("ISS-1427 C3: the pen path names the primitives where they are needed", () => {
  it("names commit: true at the pen's first filing, before any git command in the text", () => {
    const cue = text.indexOf(COMMIT_CUE);
    expect(cue).toBeGreaterThan(-1);
    // The cue sits in the paragraph where the pen files reported items.
    const filing = text.indexOf("the pen files them after verifying at HEAD");
    expect(filing).toBeGreaterThan(-1);
    expect(cue).toBeGreaterThan(filing);
    expect(text.slice(filing, cue)).not.toContain("\n\n");
    // No git command (`git <verb>`) appears before it.
    const firstGit = text.search(/`git [a-z]/);
    expect(firstGit === -1 || firstGit > cue).toBe(true);
  });

  it("names checkpoints right after the first owner-owed item in the pen path (owner-authorized rebinding)", () => {
    const cue = text.indexOf(CHECKPOINT_CUE);
    expect(cue).toBeGreaterThan(-1);
    const anchor = "never implicit succession or hand-edited parties. ";
    expect(cue).toBe(text.indexOf(anchor) + anchor.length);
    // After the intro, no owner mention comes before the sentence that the cue follows.
    const intro = text.indexOf("\n## ");
    const sentence = text.lastIndexOf(". ", text.indexOf(anchor)) + 2;
    const owner = [...text.matchAll(/owner/g)].map((m) => m.index!).filter((i) => i > intro && i < sentence);
    expect(owner).toEqual([]);
  });
});
