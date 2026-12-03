import type { TItem } from './protocol';
import { STEP_KINDS } from './turns';

/** Keep intermediate speech and evidence together above the final reply. */
export function splitWork(items: TItem[]): { work: TItem[]; answer: TItem[] } {
  const lastTool = items.findLastIndex(item => STEP_KINDS.has(item.type));
  const work: TItem[] = [], answer: TItem[] = [];
  items.forEach((item, index) => {
    const intermediate = STEP_KINDS.has(item.type) || item.type === 'reasoning' || item.type === 'plan'
      || item.type === 'agentMessage' && (item.phase === 'commentary' || index <= lastTool);
    (intermediate ? work : answer).push(item);
  });
  return { work, answer };
}
