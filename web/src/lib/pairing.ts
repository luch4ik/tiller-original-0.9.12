/**
 * What a person pastes into the token field is often the whole pairing link
 * (`https://helm/?token=…`), not the token inside it. Accept either.
 */
export function tokenFromInput(text: string): string {
  const value = text.trim();
  if (!/^https?:\/\//i.test(value)) return value;
  try {
    return new URL(value).searchParams.get('token')?.trim() || value;
  } catch {
    return value;
  }
}
