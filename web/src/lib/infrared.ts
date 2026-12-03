export type InfraredRemote = { id: string; name: string; kind: 'audio' | 'tv' | 'ac'; available: boolean; keys: string[]; reason?: string | null; control?: 'climate' };
export type InfraredControl = { label: string; key: string; group: string };

export function infraredControls(remote: InfraredRemote): InfraredControl[] {
  const pretty = (key: string) => key.replace(/[_-]/g, ' ');
  if (remote.kind === 'ac') return remote.keys.map(key => ({ key, label: key.toLowerCase() === 'power' ? 'Power toggle' : pretty(key), group: 'Presets' }));
  const controls: [string, string, string[]][] = [
    ['Power & input', 'Power toggle', ['power', 'power_toggle', 'onoff', 'on_off']],
    ['Power & input', 'Power on', ['on', 'power_on']],
    ['Power & input', 'Power off', ['off', 'power_off']],
    ['Power & input', 'Input', ['source', 'input', 'input_select']],
    ['Volume', 'Volume down', ['voldown', 'vol_down', 'volume_down', 'volume-', 'vol-', 'volminus', 'volume_minus']],
    ['Volume', 'Mute', ['mute', 'mute_toggle']],
    ['Volume', 'Volume up', ['volup', 'vol_up', 'volume_up', 'volume+', 'vol+', 'volplus', 'volume_plus']],
    ['Navigation', 'Home', ['home', 'smart_home']],
    ['Navigation', 'Menu', ['menu', 'settings']],
    ['Navigation', 'Up', ['up', 'arrow_up', 'dpad_up']],
    ['Navigation', 'Left', ['left', 'arrow_left', 'dpad_left']],
    ['Navigation', 'OK', ['ok', 'enter', 'select', 'dpad_center']],
    ['Navigation', 'Right', ['right', 'arrow_right', 'dpad_right']],
    ['Navigation', 'Down', ['down', 'arrow_down', 'dpad_down']],
    ['Navigation', 'Back', ['back', 'return']],
    ['Navigation', 'Exit', ['exit']],
    ['Channels', 'Channel down', ['channel_down', 'ch_down', 'channel-', 'ch-', 'chdown']],
    ['Channels', 'Channel up', ['channel_up', 'ch_up', 'channel+', 'ch+', 'chup']],
    ['Playback', 'Previous', ['previous', 'prev', 'rewind']],
    ['Playback', 'Play / pause', ['play_pause', 'playpause']],
    ['Playback', 'Play', ['play']],
    ['Playback', 'Pause', ['pause']],
    ['Playback', 'Stop', ['stop']],
    ['Playback', 'Next', ['next', 'forward', 'fast_forward']],
  ];
  const unused = new Set(remote.keys);
  const result: InfraredControl[] = [];
  for (const [group, label, aliases] of controls) {
    const key = remote.keys.find(key => unused.has(key) && aliases.includes(key.toLowerCase()));
    if (key) { unused.delete(key); result.push({ group, label, key }); }
  }
  for (const key of unused) result.push({ key, label: pretty(key), group: /^\d$/.test(key) ? 'Channels' : 'Other buttons' });
  return result;
}

export function parseInfrared(value: unknown): InfraredRemote[] {
  if (!value || typeof value !== 'object') throw new Error('Invalid IR capabilities');
  const body = value as Record<string, unknown>;
  if (typeof body.observedAt !== 'number' || !Number.isFinite(body.observedAt) || body.observedAt <= 0 ||
      Date.now() - body.observedAt > 120_000 || body.observedAt > Date.now() + 60_000 || !Array.isArray(body.remotes) || body.remotes.length > 32) {
    throw new Error('Current IR capabilities are unavailable');
  }
  const ids = new Set<string>();
  return body.remotes.map((value: unknown) => {
    if (!value || typeof value !== 'object') throw new Error('Invalid IR remote');
    const remote = value as Record<string, unknown>;
    if (typeof remote.id !== 'string' || !/^[a-z0-9]{20,25}$/.test(remote.id) || ids.has(remote.id) ||
        typeof remote.name !== 'string' || !['audio', 'tv', 'ac'].includes(String(remote.kind)) ||
        !Array.isArray(remote.keys) || remote.keys.length > 256 || remote.keys.some(key => typeof key !== 'string' || !/^[A-Za-z0-9_+\-]{1,40}$/.test(key))) {
      throw new Error('Invalid IR capabilities');
    }
    ids.add(remote.id);
    return { id: remote.id, name: remote.name, kind: remote.kind as InfraredRemote['kind'],
      keys: [...new Set(remote.keys)] as string[], available: remote.available === true && remote.keys.length > 0,
      reason: typeof remote.reason === 'string' ? remote.reason : null,
      ...(remote.control === 'climate' ? { control: 'climate' as const } : {}) };
  });
}
