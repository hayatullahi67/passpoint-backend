/**
 * A "contains this text" filter for a search box. Capital letters are
 * ignored, and the characters the database treats as wildcards (% and _)
 * are matched as the ordinary characters the person typed.
 */
export function matches(text: string) {
  return { contains: text.replace(/[\\%_]/g, (character) => `\\${character}`), mode: 'insensitive' as const };
}
