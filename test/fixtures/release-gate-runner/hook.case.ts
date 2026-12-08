// T-570 ruling (b) proof: a beforeAll that times out (file-level hook failure, never exceptable).
import { beforeAll, describe, it } from "vitest";

describe("gate hook", () => {
  beforeAll(async () => {
    await new Promise((r) => setTimeout(r, 1_500));
  }, 300);
  it("never runs", () => {});
});
