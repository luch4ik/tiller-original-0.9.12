/** Long-press → per-message actions. The provider lives in the app shell. */
import { createContext, useContext } from 'react';
import type { TItem } from './protocol';

export const ItemMenuContext = createContext<(item: TItem) => void>(() => {});

export function useItemMenu(): (item: TItem) => void {
  return useContext(ItemMenuContext);
}
