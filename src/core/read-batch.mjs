import { readFileSync } from 'node:fs';
import { workerData } from 'node:worker_threads';

const { files, port, ready } = workerData;
const texts = [];
let bytes = 0;
try {
  // Bound the queued text for journals containing large documents. The
  // calling thread reads any remaining files as it reaches them.
  for (const file of files) {
    if (bytes >= 4 * 1024 * 1024) break;
    try {
      const text = readFileSync(file, 'utf8');
      bytes += Buffer.byteLength(text);
      texts.push(text);
    } catch {
      texts.push(null);
    }
  }
  port.postMessage(texts);
} finally {
  port.close();
  Atomics.store(ready, 0, 1);
  Atomics.notify(ready, 0);
}
