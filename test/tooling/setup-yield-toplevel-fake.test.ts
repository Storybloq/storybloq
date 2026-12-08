/**
 * Suite reliability: a file that turns the default fake timers on at its top level, before any test. The setup
 * file captured the real setImmediate before this file was imported, so the yield after each test still completes.
 */
import { afterAll, expect, it, vi } from "vitest";

vi.useFakeTimers();
afterAll(() => { vi.useRealTimers(); });

it("runs under the default fake timers, set at the file's top level", () => {
  expect(vi.isFakeTimers()).toBe(true);
});
it("still starts after the first: the yield between them completed under those fake timers", () => {
  expect(vi.isFakeTimers()).toBe(true);
});
