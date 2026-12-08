// T-570 accepted-exceptions proof: times out only when GATE_FIXTURE_SLOW=1 (the first run), passes alone on rerun.
import { describe, it } from "vitest";

describe("gate exceptions", () => {
  it("waits", async () => {
    await new Promise((r) => setTimeout(r, process.env.GATE_FIXTURE_SLOW === "1" ? 1_500 : 1));
  }, 300);
});
