// zlib's raw deflate as the ByteTransform zip.ts pipes an entry through,
// with backpressure on every Node version (docs/design/zip.md, "Backpressure").
//
// Not Duplex.toWeb(zlib.createDeflateRaw()), nor CompressionStream, which
// wraps it: before Node 24.19 and 26.4, and in every 20.x and 22.x so far,
// their writable side counts the high-water mark (16,384 or 65,536) in chunks
// instead of bytes, so it takes in a whole file while the output waits.

import zlib from "node:zlib";
import type { ByteTransform } from "./zip.js";

/**
 * A raw-deflate transform that takes one chunk at a time: a write settles
 * once zlib has compressed the chunk and handed on its output, which it only
 * does as the output is read. At most one more chunk waits in the writable's
 * queue, and Node holds up to its stream high-water mark (64 KiB) of output.
 */
export function deflateRaw(level: number): ByteTransform {
  const deflate = zlib.createDeflateRaw({ level });
  const output: AsyncIterator<Uint8Array> = deflate[Symbol.asyncIterator]();
  // Errors arrive through the write callbacks and `output`; without a
  // listener, one while neither is waiting would crash the process.
  deflate.on("error", () => {});

  /** Rejects the write or close in progress: zlib drops its callback when destroyed. */
  let interrupt: (reason: unknown) => void = () => {};
  const settled = (start: (done: (err?: Error | null) => void) => void) =>
    new Promise<void>((resolve, reject) => {
      interrupt = reject;
      start((err) => (err ? reject(err) : resolve()));
    });

  let input!: WritableStreamDefaultController;
  let result!: ReadableStreamDefaultController<Uint8Array>;
  return {
    writable: new WritableStream<Uint8Array>(
      {
        start(controller) {
          input = controller;
          deflate.on("close", () => {
            if (deflate.writableFinished) return;
            // Cancelled or failed half-way: fail the input too, which
            // cancels the source piped into it.
            const reason = deflate.errored ?? new Error("The compressor was closed");
            interrupt(reason);
            input.error(reason);
          });
        },
        write: (chunk) => settled((done) => deflate.write(chunk, done)),
        close: () => settled((done) => deflate.end(done)),
        abort(reason) {
          result.error(reason);
          deflate.destroy();
        },
      },
      { highWaterMark: 1 },
    ),
    readable: new ReadableStream<Uint8Array>(
      {
        start(controller) {
          result = controller;
        },
        async pull(controller) {
          const { done, value } = await output.next();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        cancel() {
          deflate.destroy();
        },
      },
      { highWaterMark: 0 },
    ),
  };
}
