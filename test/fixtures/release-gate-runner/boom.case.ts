// T-570 gate change (2): every test passes, but an error is thrown outside any test, so Vitest records a runner-level error.
import { it, expect } from "vitest";
it("passes while an error escapes it", async () => {
  setTimeout(() => {
    throw new Error("escaped outside any test");
  }, 0);
  await new Promise((r) => setTimeout(r, 50));
  expect(1).toBe(1);
});
