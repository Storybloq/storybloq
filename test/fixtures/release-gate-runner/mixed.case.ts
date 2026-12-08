// T-570 proof: one test with a soft assertion failure AND a timeout in its own errors.
import { describe, expect, it } from "vitest";

describe("gate mixed", () => {
  it("both", async () => {
    expect.soft(1).toBe(2);
    await new Promise((r) => setTimeout(r, 1_500));
  }, 300);
});
