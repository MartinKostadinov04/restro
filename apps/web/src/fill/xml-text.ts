/**
 * What a workbook can't hold: a character XML doesn't allow or discourages would make a file Excel
 * can't open. It is taken out on the way into one, and a text that lost it counts as unchanged when
 * the file comes back.
 */
const LOST =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it finds
  /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x84\x86-\x9F\uFFFD\p{Surrogate}\p{Noncharacter_Code_Point}]/gu

export const xmlText = (text: string): string => text.replace(LOST, '')
