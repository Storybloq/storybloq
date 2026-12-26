/**
 * ISS-1544: the end of a stream of output, in a fixed amount of memory and in
 * time that does not depend on how the stream is cut into chunks.
 */
export class OutputEnd {
  private readonly ring: Buffer;
  private seen = 0;

  /** `before`: how many of the bytes in front of the kept ones are held too, to read those by. */
  constructor(private readonly kept: number, before: number) {
    this.ring = Buffer.alloc(kept + before);
  }

  push(chunk: Buffer): void {
    const size = this.ring.length;
    const last = chunk.length > size ? chunk.subarray(chunk.length - size) : chunk;
    const at = (this.seen + chunk.length - last.length) % size;
    const copied = last.copy(this.ring, at);
    last.copy(this.ring, 0, copied);
    this.seen += chunk.length;
  }

  /** The kept end, with what is held of the bytes in front of it; null while there is no more output than is kept. */
  end(): Buffer | null {
    if (this.seen <= this.kept) return null;
    if (this.seen < this.ring.length) return Buffer.from(this.ring.subarray(0, this.seen));
    const at = this.seen % this.ring.length;
    return Buffer.concat([this.ring.subarray(at), this.ring.subarray(0, at)]);
  }
}
