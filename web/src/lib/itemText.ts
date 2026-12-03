/** Plain-text extraction per item type — what "copy" copies. */
import type { TItem } from './protocol';

export function itemText(item: TItem): string {
  const it = item as any;
  switch (item.type) {
    case 'userMessage':
      return (it.content ?? [])
        .map((part: any) => (part?.type === 'text' ? part.text : ''))
        .join('')
        .trim();
    case 'agentMessage':
    case 'plan':
      return String(it.text ?? '').trim();
    case 'reasoning':
      return [...(it.summary ?? []), ...(it.content ?? [])].filter(Boolean).join('\n\n').trim();
    case 'commandExecution':
      return [it.command, it.aggregatedOutput].filter(Boolean).join('\n').trim();
    case 'tiller/term':
      return [`!${it.command ?? ''}`, it.output].filter(Boolean).join('\n').trim();
    case 'tiller/gen':
      return String(it.prompt ?? '');
    case 'fileChange':
      return (it.changes ?? [])
        .map((change: any) => [change.path, change.unifiedDiff ?? change.diff].filter(Boolean).join('\n'))
        .join('\n\n')
        .trim();
    case 'mcpToolCall':
    case 'dynamicToolCall': {
      try {
        return JSON.stringify({ tool: it.tool, arguments: it.arguments, result: it.result }, null, 2);
      } catch {
        return String(it.tool ?? '');
      }
    }
    case 'webSearch':
      return String(it.query ?? '');
    case 'imageView':
      return String(it.path ?? '');
    default:
      return '';
  }
}
