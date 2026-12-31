// Duplex.toWeb() as Node 20, 22, and 24 before 24.19 have it, on any Node:
// its writable side takes the stream's high-water mark as a number of
// chunks, not bytes (docs/design/zip.md, "Backpressure"). A newer Node hides
// what code that relies on it does there, so the backpressure tests put this
// in place first.

import { Duplex } from "node:stream";

/** Replace Duplex.toWeb(); returns a function that puts the original back. */
export function stubOldToWeb() {
  const real = Duplex.toWeb;
  Duplex.toWeb = (duplex, options) => {
    const { readable, writable } = real(duplex, options);
    const writer = writable.getWriter();
    writer.closed.catch(() => {});
    return {
      readable,
      writable: new WritableStream(
        {
          write: (chunk) => writer.write(chunk),
          close: () => writer.close(),
          abort: (reason) => writer.abort(reason),
        },
        { highWaterMark: 16384 },
      ),
    };
  };
  return () => {
    Duplex.toWeb = real;
  };
}
