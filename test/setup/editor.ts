/** Editor command for fixed test arguments, which may contain spaces or shell punctuation. */
export function nodeEditor(...args: string[]): string {
  return [process.execPath, ...args].map((arg) => `"${arg}"`).join(' ');
}
