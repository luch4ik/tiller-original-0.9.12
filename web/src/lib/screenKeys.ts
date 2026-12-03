/** X keysyms for the keys a phone keyboard reports by name rather than as text. */
export const NAMED_KEYS: Record<string, number> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Escape: 0xff1b,
  Home: 0xff50,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  End: 0xff57,
  Delete: 0xffff,
};

/** One character's X keysym: Latin-1 maps to itself, the rest of Unicode to
 * 0x01000000 + code point (the X11 convention xkbcommon understands). */
export function keysymFor(codepoint: number): number {
  return (codepoint >= 0x20 && codepoint <= 0x7e) || (codepoint >= 0xa0 && codepoint <= 0xff)
    ? codepoint : 0x01000000 | codepoint;
}

/** Typed text → keysyms, one per character; newlines are Return. */
export function keysymsForText(text: string): number[] {
  const out: number[] = [];
  for (const char of text) out.push(char === '\n' || char === '\r' ? NAMED_KEYS.Enter : keysymFor(char.codePointAt(0)!));
  return out;
}
