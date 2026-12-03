/**
 * Head + tail of an oversized blob. A tool result or shell dump can run to
 * megabytes; painting it whole stalls a phone for seconds, so the transcript
 * shows both ends and says how much sits between them.
 */

/** Default shown per blob. */
export const TEXT_CAP = 16 * 1024;
/** Even "show all" stops here. */
export const TEXT_CAP_MAX = 200 * 1024;

export type CappedText = {
  text: string;
  /** Characters elided from the middle; 0 when nothing was cut. */
  hidden: number;
};

const ELLIPSIS = '\n⋯\n';

export function capText(text: string, cap = TEXT_CAP): CappedText {
  if (text.length <= cap) return { text, hidden: 0 };
  const head = Math.ceil(cap / 2);
  const tail = cap - head;
  return {
    text: text.slice(0, head) + ELLIPSIS + (tail > 0 ? text.slice(-tail) : ''),
    hidden: text.length - cap,
  };
}

/** "3 KB" / "512 KB" for the hidden-count label. */
export function kilobytes(chars: number): string {
  return `${Math.max(1, Math.round(chars / 1024))} KB`;
}
