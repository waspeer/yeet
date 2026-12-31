// How far createZip() reads ahead of a consumer that stops: a synthetic
// entry made on demand, and a reader that takes a few MiB and then waits
// (docs/design/zip.md, "Backpressure"). Only Web APIs: the same check runs in
// Node, workerd and the browsers.

import type { ZipEntry } from "../../packages/cli/src/zip.js";
import { noise } from "./fixtures.ts";

export const MiB = 1024 * 1024;

/** Incompressible bytes made as they are read; `read()` is how many were. */
export function countedEntry(size: number, chunkSize: number) {
  let read = 0;
  let cancelled = false;
  const entry: ZipEntry = {
    path: "noise.bin",
    size,
    lastModified: Date.UTC(2026, 9, 7, 12, 34, 56),
    stream: () => {
      const fill = noise(9);
      let left = size;
      return new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (left <= 0) return controller.close();
            const chunk = new Uint8Array(Math.min(chunkSize, left));
            fill(chunk);
            left -= chunk.length;
            read += chunk.length;
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
    },
  };
  return { entry, read: () => read, cancelled: () => cancelled };
}

/** Take at least `take` bytes, then stop until `read()` has not changed for `quietMs`. */
export async function takeAndStop(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  read: () => number,
  take: number,
  quietMs = 500,
): Promise<{ chunks: Uint8Array[]; taken: number; read: number }> {
  const chunks: Uint8Array[] = [];
  let taken = 0;
  while (taken < take) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    taken += value.length;
  }
  for (let last = -1; last !== read(); ) {
    last = read();
    await new Promise((resolve) => setTimeout(resolve, quietMs));
  }
  return { chunks, taken, read: read() };
}
