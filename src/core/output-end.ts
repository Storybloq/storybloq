/**
 * ISS-1544: the end of a stream of output, in a fixed amount of memory and in
 * time that does not depend on how the stream is cut into chunks.
 */
export class OutputEnd {
  /** One byte more than is kept: it says whether the kept end starts a line. */
  private readonly ring: Buffer;
  private seen = 0;

  constructor(private readonly kept: number) {
    this.ring = Buffer.alloc(kept + 1);
  }

  push(chunk: Buffer): void {
    const size = this.ring.length;
    const last = chunk.length > size ? chunk.subarray(chunk.length - size) : chunk;
    const at = (this.seen + chunk.length - last.length) % size;
    const copied = last.copy(this.ring, at);
    last.copy(this.ring, 0, copied);
    this.seen += chunk.length;
  }

  /** The byte before the kept end and the kept end itself; null while there is no more output than is kept. */
  end(): Buffer | null {
    if (this.seen <= this.kept) return null;
    const at = this.seen % this.ring.length;
    return Buffer.concat([this.ring.subarray(at), this.ring.subarray(0, at)]);
  }
}
