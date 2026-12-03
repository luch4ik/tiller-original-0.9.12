/**
 * Home suggestions are learned from thread previews, and a preview is not
 * always something the person typed: a Hermes thread previews the assistant's
 * greeting ("Hola, ¿en qué te puedo ayudar hoy?") and an unnamed session
 * previews its id ("tiller-mu7ug172-keouqq"). Neither is a prompt anyone
 * would send again, so neither may be offered as one.
 */

/** One token that reads as a machine id: uuids, `prefix-abc123-xyz9`, long hex. */
export function looksLikeId(text: string): boolean {
  const value = text.trim();
  if (!value || /\s/.test(value)) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return true;
  if (/^[0-9a-f]{12,}$/i.test(value)) return true;
  // Several dash/underscore-joined chunks, at least one mixing letters and digits.
  const chunks = value.split(/[-_:.]/);
  return chunks.length >= 2 && chunks.some((c) => /\d/.test(c) && /[a-z]/i.test(c)) && /^[\w:.-]+$/.test(value);
}

/**
 * The assistant talking, not the person: a greeting, an offer of help or an
 * answer's opening. Matched in the languages this house uses.
 */
const ASSISTANT_VOICE: RegExp[] = [
  /\b(how|what) (can|may|could) i (help|assist|do for) you\b/i,
  /\bi(?:'|’)?m here to help\b/i,
  /\b(happy|glad) to help\b/i,
  /\bhow can i be of (help|assistance)\b/i,
  /\bwhat would you like (me )?to do\b/i,
  /^(hello|hi|hey|hola|bonjour|ciao|shalom|привет|здравствуйте)\b[!,.]?\s+.*\?$/i,
  /^(sure|certainly|of course|absolutely)[!,.]/i,
  /^(here(?:'|’)s|here is|i(?:'|’)ll|i will|i(?:'|’)ve|i have)\b/i,
  /¿?en qu[eé] (te|le) puedo ayudar/i,
  /¿?c[oó]mo (te|le) puedo ayudar/i,
  /чем (я )?могу (вам |тебе )?помочь/i,
  /в ч[её]м (я )?могу (вам |тебе )?помочь/i,
  /איך אני יכול(ה)? לעזור/,
];

export function looksLikeAssistant(text: string): boolean {
  const value = text.replace(/\s+/g, ' ').trim();
  return ASSISTANT_VOICE.some((pattern) => pattern.test(value));
}

/** Suggestions a person could actually send again. */
export function usableSuggestions<T extends { text: string }>(list: T[]): T[] {
  return list.filter((s) => {
    const text = s.text.trim();
    return text.length >= 3 && !looksLikeId(text) && !looksLikeAssistant(text);
  });
}
