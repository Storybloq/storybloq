/** ISS-1544: the kept end of a stream, whatever the chunks it arrives in. */
import { describe, expect, it } from "vitest";
import { OutputEnd } from "../../src/core/output-end.js";

const KEPT = 64 * 1024;
const bytes = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31 + (i >> 8)) % 251));

describe("the end of a stream of output (ISS-1544)", () => {
  it("many one-byte chunks: the last bytes are kept, and the one before them", () => {
    const all = bytes(KEPT * 3 + 7);
    const end = new OutputEnd(KEPT);
    for (let i = 0; i < all.length; i++) end.push(all.subarray(i, i + 1));
    expect(end.end()!.equals(all.subarray(all.length - KEPT - 1))).toBe(true);
  });

  it("answers for every length and every chunk size around its own", () => {
    for (let size = 1; size <= 20; size++) {
      for (let length = 0; length <= 40; length++) {
        const all = bytes(length);
        const end = new OutputEnd(8);
        for (let i = 0; i < length; i += size) end.push(all.subarray(i, i + size));
        const expected = length > 8 ? [...all.subarray(length - 9)] : null;
        expect(end.end() && [...end.end()!], `${length} bytes in chunks of ${size}`).toEqual(expected);
      }
    }
  });
});
