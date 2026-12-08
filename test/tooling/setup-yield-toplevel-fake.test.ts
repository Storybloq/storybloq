/**
 * Suite reliability: a file that turns the default fake timers on at its top level, before any test. The setup
 * file captured the real setImmediate before this file was imported, so its before-test and after-test yields
 * still complete. One self-contained row.
 */
import { afterAll, expect, it, vi } from "vitest";

vi.useFakeTimers();
afterAll(() => { vi.useRealTimers(); });

it("runs under the default fake timers set at the file's top level: the yields around it completed", () => {
  expect(vi.isFakeTimers()).toBe(true);
});
