export type TvCommand = { id: string; label: string; group: string; value?: { type: 'integer' | 'boolean'; min?: number; max?: number } };
export type TvState = { id: string; name: string; model: string | null; available: boolean; power: 'on' | 'off' | 'unknown'; volume: number | null; muted: boolean | null; readback: true; observedAt: number; commands: TvCommand[]; reason: string | null };

export function parseTv(value: unknown, now = Date.now()): TvState {
  if (!value || typeof value !== 'object') throw Error('TV status unavailable');
  const row = value as Record<string, unknown>;
  if (row.id !== 'samsung-tv' || typeof row.name !== 'string' || row.readback !== true ||
      typeof row.observedAt !== 'number' || !Number.isFinite(row.observedAt) || now - row.observedAt > 120_000 || row.observedAt > now + 60_000 ||
      !Array.isArray(row.commands) || row.commands.length > 64) throw Error('Current TV capabilities unavailable');
  const ids = new Set<string>();
  const commands = row.commands.map((command: unknown): TvCommand => {
    if (!command || typeof command !== 'object') throw Error('Invalid TV command');
    const item = command as Record<string, unknown>;
    if (typeof item.id !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(item.id) || ids.has(item.id) ||
        typeof item.label !== 'string' || !['volume', 'power', 'navigation', 'playback', 'input'].includes(String(item.group))) throw Error('Invalid TV command');
    ids.add(item.id);
    let value: TvCommand['value'];
    if (item.value !== undefined) {
      const spec = item.value as Record<string, unknown> | null;
      if (!spec || typeof spec !== 'object' || !['integer', 'boolean'].includes(String(spec.type))) throw Error('Invalid TV command value');
      if (spec.type === 'integer') {
        if (!Number.isInteger(spec.min) || !Number.isInteger(spec.max) || Number(spec.min) < 0 || Number(spec.max) > 100 || Number(spec.min) > Number(spec.max)) throw Error('Invalid TV command bounds');
        value = { type: 'integer', min: Number(spec.min), max: Number(spec.max) };
      } else value = { type: 'boolean' };
    }
    return { id: item.id, label: item.label.slice(0, 80), group: String(item.group), ...(value ? { value } : {}) };
  });
  return { id: row.id, name: row.name.slice(0, 100), model: typeof row.model === 'string' ? row.model.slice(0, 100) : null,
    available: row.available === true, power: row.power === 'on' || row.power === 'off' ? row.power : 'unknown',
    volume: Number.isInteger(row.volume) && Number(row.volume) >= 0 && Number(row.volume) <= 100 ? Number(row.volume) : null,
    muted: typeof row.muted === 'boolean' ? row.muted : null, readback: true, observedAt: row.observedAt,
    commands, reason: typeof row.reason === 'string' ? row.reason.slice(0, 300) : null };
}

export function validTvValue(command: TvCommand, value?: number | boolean): boolean {
  if (!command.value) return value === undefined;
  if (command.value.type === 'boolean') return typeof value === 'boolean';
  return typeof value === 'number' && Number.isInteger(value) && value >= (command.value.min ?? 0) && value <= (command.value.max ?? 100);
}
