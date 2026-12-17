import { stripVTControlCharacters } from 'node:util';

/** Preserve paragraphs and tabs, excluding terminal commands and other control bytes. */
export function terminalText(text: string): string {
  return stripVTControlCharacters(text.replace(/\r\n/g, '\n')).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

/** Only the CLI's own palette is meaningful in a formatted command result. */
export function terminalMessage(text: string, colors: boolean): string {
  if (!colors) return terminalText(text);
  return text.split(/(\x1b\[(?:0|1|2|32|33|34|38;5;30)m)/).map(
    (part, index) => index % 2 === 0 ? terminalText(part) : part,
  ).join('');
}
