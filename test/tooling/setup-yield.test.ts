/**
 * Suite reliability: test/setup.ts yields one real macrotask after every test, so the worker reads its RPC
 * replies between synchronous tests (a chain of them over 60 s otherwise ends in a runner-level
 * `Timeout calling "onTaskUpdate"`). These rows pin the yield, its order and its immunity to fake timers.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

describe("the setup file's yield between tests (suite reliability)", () => {
  let ranBetween = false;
  it("schedules a real macrotask and ends synchronously", () => {
    setImmediate(() => { ranBetween = true; });
    expect(ranBetween).toBe(false);
  });
  it("finds it ran before this test started: a macrotask turn happens between tests", () => {
    expect(ranBetween).toBe(true);
  });

  it("leaves the default fake timers (setImmediate among them) on at its end", () => {
    vi.useFakeTimers();
    expect(vi.isFakeTimers()).toBe(true);
  });
  it("still starts: the yield after the previous test went through the real setImmediate, not the faked one", () => {
    expect(vi.isFakeTimers()).toBe(true);
    vi.useRealTimers();
  });
});

describe("the yield runs after a file's own afterEach", () => {
  let fromHook = false;
  afterEach(() => { setImmediate(() => { fromHook = true; }); });
  it("ends with nothing scheduled by itself", () => {
    expect(fromHook).toBe(false);
  });
  it("finds the macrotask its predecessor's afterEach scheduled has run: the yield came after that hook", () => {
    expect(fromHook).toBe(true);
  });
});
