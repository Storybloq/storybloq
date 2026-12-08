/**
 * Suite reliability: test/setup.ts yields one real macrotask after every test (and before every test, the fallback
 * when a cleanup throws), so the worker reads its RPC replies between synchronous tests; a chain of them over 60 s
 * otherwise ends in a runner-level `Timeout calling "onTaskUpdate"`. Each row is self-contained: what it schedules
 * is observed by its own describe's hooks, so a -t filter or a shuffled order cannot fail it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

describe("after a test, a real macrotask turn runs before the describe's afterAll", () => {
  let ran = false;
  afterAll(() => { expect(ran, "the macrotask scheduled in the test had not run").toBe(true); });
  it("schedules a real macrotask and ends synchronously", () => {
    setImmediate(() => { ran = true; });
    expect(ran).toBe(false);
  });
});

describe("before a test, a real macrotask turn runs after the describe's beforeAll", () => {
  let ran = false;
  beforeAll(() => { setImmediate(() => { ran = true; }); });
  it("finds the macrotask its beforeAll scheduled has run: the setup file's beforeEach yielded", () => {
    expect(ran).toBe(true);
  });
});

describe("the after-test yield runs after a file's own afterEach", () => {
  let ran = false;
  afterEach(() => { setImmediate(() => { ran = true; }); });
  afterAll(() => { expect(ran, "the macrotask this file's afterEach scheduled had not run").toBe(true); });
  it("ends with nothing scheduled by itself", () => {
    expect(ran).toBe(false);
  });
});

describe("the yields complete under the default fake timers (setImmediate among them)", () => {
  afterAll(() => { vi.useRealTimers(); }); // after every yield of the row, whatever the row's outcome
  it("leaves the default fake timers on at its end; its after-test yield still completes", () => {
    vi.useFakeTimers();
    expect(vi.isFakeTimers()).toBe(true);
  });
});

describe("the yields complete when a describe fakes timers in its own beforeAll", () => {
  beforeAll(() => { vi.useFakeTimers(); });
  afterAll(() => { vi.useRealTimers(); });
  it("runs under those fake timers: its before-test and after-test yields completed", () => {
    expect(vi.isFakeTimers()).toBe(true);
  });
});
