import messages from './messages.ru.json';
import { getLanguage, useLanguage } from './preferences';

export function tr(text: string): string {
  return getLanguage() === 'ru' ? (messages as Record<string, string>)[text] ?? text : text;
}
export function useTranslation() { useLanguage(); return tr; }
