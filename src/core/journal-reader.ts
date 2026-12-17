import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';

type Batch = Array<string | null>;

// Worker startup costs more than a small journal read. Each reader needs
// enough work to amortize it, and the main thread handles one range too.
const FILES_PER_READER = 2_000;
const MAX_READERS = 4;

/** A failed or unavailable helper leaves its range to the synchronous reader. */
function prefetch(files: string[]): () => Batch {
  const { port1, port2 } = new MessageChannel();
  const ready = new Int32Array(new SharedArrayBuffer(4));
  let worker: Worker;
  try {
    worker = new Worker(new URL('./read-batch.mjs', import.meta.url), {
      workerData: { files, port: port2, ready },
      transferList: [port2],
      execArgv: [],
    });
  } catch {
    port1.close();
    port2.close();
    return () => [];
  }
  worker.on('error', () => port1.close());
  return () => {
    // loadOrBuild is synchronous. Wait only for the current range, with a
    // deadline in case a worker could not start. The message precedes ready.
    if (Atomics.wait(ready, 0, 0, 2000) === 'timed-out') void worker.terminate();
    const batch = receiveMessageOnPort(port1)?.message as Batch | undefined;
    port1.close();
    return batch ?? [];
  };
}

/**
 * Overlap file opens only on large journals. The main thread reads its own
 * range first, then consumes prefetched ranges in the original traversal
 * order so duplicate resolution and damage reports stay deterministic.
 */
export function* readJournalFiles(files: string[]): Generator<string | null> {
  const readers = Math.max(1, Math.min(
    MAX_READERS, availableParallelism(), Math.floor(files.length / FILES_PER_READER),
  ));
  const size = Math.ceil(files.length / readers);
  const batches: Array<() => Batch> = [];
  for (let start = size; start < files.length; start += size) {
    batches.push(prefetch(files.slice(start, start + size)));
  }

  for (let range = 0; range < readers; range++) {
    const batch = range === 0 ? [] : batches[range - 1]!();
    yield* batch;
    const start = range * size;
    const end = Math.min(files.length, start + size);
    for (let i = start + batch.length; i < end; i++) {
      try {
        yield readFileSync(files[i]!, 'utf8');
      } catch {
        yield null;
      }
    }
  }
}
