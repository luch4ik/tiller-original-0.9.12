export type Capabilities = Record<'owner'|'coding'|'shell'|'generation'|'speechOutput'|'calls'|'notifications'|'defaultModel'|'rename'|'devices'|'gates'|'uploads'|'dictation'|'music', boolean>;
export const NO_CAPABILITIES: Capabilities = {owner:false,coding:false,shell:false,generation:false,speechOutput:false,calls:false,notifications:false,defaultModel:false,rename:false,devices:false,gates:false,uploads:false,dictation:false,music:false};
export function parseCapabilities(value: unknown): Capabilities {
  const raw = value && typeof value === 'object' ? value as Record<string,unknown> : {};
  return Object.fromEntries(Object.keys(NO_CAPABILITIES).map(k => [k,raw[k] === true])) as Capabilities;
}

/**
 * The last capabilities this helm granted, kept so one failed request at
 * launch (a blip, a restart's 502) does not drop the owner to the guest UI
 * for the whole session. The helm still enforces every capability; this
 * only decides what the screen offers while it is being asked again.
 */
export const CAPABILITIES_KEY = 'tiller.capabilities';

export function loadCachedCapabilities(): Capabilities | null {
  try {
    const raw = localStorage.getItem(CAPABILITIES_KEY);
    return raw ? parseCapabilities(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function saveCachedCapabilities(value: Capabilities): void {
  try {
    localStorage.setItem(CAPABILITIES_KEY, JSON.stringify(value));
  } catch {
    /* private mode: the next launch asks again */
  }
}

/** A different person pairing this browser must not inherit the previous grant. */
export function clearCachedCapabilities(): void {
  try {
    localStorage.removeItem(CAPABILITIES_KEY);
  } catch {
    /* nothing stored */
  }
}
