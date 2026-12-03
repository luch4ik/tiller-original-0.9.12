import type { ModelChoice } from './protocol';

/**
 * Recently picked routes, newest first. The key predates this module (the
 * picker wrote it and never read it back); keeping it means a device's
 * history survives the move.
 */
export const RECENT_MODELS_KEY = 'tiller.recentModels';
const RECENT_MAX = 5;

function isChoice(value: unknown): value is ModelChoice {
  const raw = value as ModelChoice | null;
  return !!raw && typeof raw === 'object' && typeof raw.id === 'string' && raw.id !== ''
    && typeof raw.label === 'string' && (raw.provider === null || typeof raw.provider === 'string');
}

export function sameRoute(a: ModelChoice | null | undefined, b: ModelChoice | null | undefined): boolean {
  if (!a || !b) return a == b;
  return a.id === b.id && (a.provider ?? null) === (b.provider ?? null);
}

/** Pure: the list after `choice` is picked — deduplicated by route, capped. */
export function withRecent(list: readonly ModelChoice[], choice: ModelChoice): ModelChoice[] {
  return [choice, ...list.filter((model) => !sameRoute(model, choice))].slice(0, RECENT_MAX);
}

export function loadRecentModels(): ModelChoice[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(RECENT_MODELS_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(isChoice).slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

export function pushRecentModel(choice: ModelChoice): ModelChoice[] {
  const next = withRecent(loadRecentModels(), choice);
  try {
    localStorage.setItem(RECENT_MODELS_KEY, JSON.stringify(next));
  } catch {
    /* private mode: the list lives for this page only */
  }
  return next;
}

/**
 * Whether a saved route still exists in the helm's catalogue. `unknown` when
 * the catalogue itself could not be read — a failed fetch is not evidence
 * that the route went away.
 */
export function routeAvailability(
  choice: ModelChoice | null,
  catalog: { models: ModelChoice[]; error?: string },
): 'ok' | 'unavailable' | 'unknown' {
  if (!choice) return 'ok';
  if (catalog.error || catalog.models.length === 0) return 'unknown';
  return catalog.models.some((model) => sameRoute(model, choice)) ? 'ok' : 'unavailable';
}

/** Engine routes are listed in the small startup catalogue; the rest need the full one. */
export function isEngineRoute(choice: ModelChoice | null): boolean {
  return !!choice && ((choice.provider === 'hermes' && choice.id === 'hermes-agent') || choice.provider === 'claude');
}
