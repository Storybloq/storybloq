// T-570 ruling (b) proof: a plain assertion failure.
import { describe, expect, it } from "vitest";

describe("gate assert", () => {
  it("fails", () => {
    expect(1).toBe(2);
  });
});
