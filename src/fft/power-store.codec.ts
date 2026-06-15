/**
 * Binary codec for FFT power-of-2 distributions — the single source of truth for
 * the on-disk `{power}.bin` format, shared by {@link PowerStoreService} (async,
 * Nest-injected) and the `fft.thread` worker thread. Keeping it here means the
 * format can never drift between the two read/write paths.
 *
 * Format (little-endian throughout)
 * ---------------------------------
 *   [ float64  resolution  (8 bytes)      ]
 *   [ uint32   prob_length (4 bytes)      ]
 *   [ float64  prob[0..N]  (N × 8 bytes)  ]
 *
 * The support array is intentionally NOT stored — it is derivable from
 * `i * resolution` and unused during convolution, so omitting it halves storage.
 */
import { randomBytes } from 'crypto';
import { threadId } from 'worker_threads';
import { IDistribution } from '../common/interfaces/distribution.interface';

/**
 * A private, collision-free temp path for the atomic write of `file`.
 *
 * The write protocol is "write `.tmp`, then rename onto `file`". Two writers of
 * the SAME power — e.g. two BullMQ worker threads convolving the same distKey,
 * or the sync HTTP path racing a thread — must NOT share one `.tmp` name, or
 * their `writeFile`s interleave on the same path and their `rename`s race. The
 * pid + thread id + random token give every in-flight write its own temp file;
 * the final `rename` onto `file` remains atomic and last-writer-wins (the bytes
 * are deterministic for a given power, so whichever lands last is identical).
 */
export function atomicTmpPath(file: string): string {
  return `${file}.${process.pid}.${threadId}.${randomBytes(6).toString('hex')}.tmp`;
}

/** Encode a distribution to the compact binary buffer. */
export function encodeDist(dist: IDistribution): Buffer {
  const { prob, resolution } = dist;
  const header = Buffer.allocUnsafe(12);
  header.writeDoubleLE(resolution, 0);
  header.writeUInt32LE(prob.length, 8);
  const probBuf = Buffer.from(new Float64Array(prob).buffer);
  return Buffer.concat([header, probBuf]);
}

/**
 * Decode a buffer produced by {@link encodeDist}. Throws on truncated/malformed
 * data so callers can treat the entry as a cache miss.
 *
 * Uses `readDoubleLE` per element rather than a Float64Array view to avoid
 * alignment errors when the Buffer is sliced from Node's shared pool (where
 * `byteOffset` may not be 8-byte aligned). The returned `support` is empty.
 */
export function decodeDist(buf: Buffer): IDistribution {
  if (buf.length < 12) {
    throw new Error(`Truncated power store entry: ${buf.length} bytes`);
  }
  const resolution = buf.readDoubleLE(0);
  const length = buf.readUInt32LE(8);
  if (buf.length < 12 + length * 8) {
    throw new Error(
      `Truncated power store entry: expected ${12 + length * 8} bytes, got ${buf.length}`,
    );
  }
  const prob = new Array<number>(length);
  for (let i = 0; i < length; i++) {
    prob[i] = buf.readDoubleLE(12 + i * 8);
  }
  return { prob, support: [], resolution };
}
