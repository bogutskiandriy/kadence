import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function journalEventPaths(root: string): string[] {
  const events = join(root, '.kadence', 'events');
  return readdirSync(events, { withFileTypes: true })
    .filter((bucket) => bucket.isDirectory())
    .flatMap((bucket) => {
      const dir = join(events, bucket.name);
      return readdirSync(dir, { withFileTypes: true })
        .filter((file) => file.isFile() && file.name.endsWith('.json'))
        .map((file) => join(dir, file.name));
    });
}

export function readJournalEventsText(root: string): string {
  return journalEventPaths(root).map((path) => readFileSync(path, 'utf8')).join('');
}
