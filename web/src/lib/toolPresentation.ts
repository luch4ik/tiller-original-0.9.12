/** Presentation only: never change the payload sent to the tool. */
function parsed(value: unknown): unknown {
  if (typeof value !== 'string' || !/^[\[{]/.test(value.trim())) return value;
  try { return JSON.parse(value); } catch { return value; }
}

export function toolArgumentsText(value: unknown): string {
  const data = parsed(value);
  if (data == null) return '';
  return typeof data === 'string' ? data : JSON.stringify(data, null, 2);
}

export function toolEvidenceText(value: unknown): string {
  const data = parsed(value);
  if (Array.isArray(data)) return data.map(toolEvidenceText).join('\n\n');
  if (data && typeof data === 'object' && 'text' in data && typeof data.text === 'string') {
    return toolEvidenceText(data.text);
  }
  return toolArgumentsText(data);
}

export function toolInputPreview(value: unknown): string {
  const data = parsed(value);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return '';
  const args = data as Record<string, unknown>;
  for (const key of ['command', 'cmd', 'path', 'file_path', 'query', 'url', 'description']) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      return args[key].replace(/\s+/g, ' ').trim();
    }
  }
  return '';
}
