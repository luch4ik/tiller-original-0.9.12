export type SessionNamingSettings = {
  enabled: boolean;
  model: string;
  configured: boolean;
  models: { id: string; label: string }[];
  pending: number;
  error: string | null;
};

export function parseSessionNaming(value: unknown): SessionNamingSettings {
  const body = value as SessionNamingSettings | null;
  if (!body || typeof body.enabled !== 'boolean' || typeof body.configured !== 'boolean' || typeof body.model !== 'string' ||
      !Array.isArray(body.models) || body.models.some(model => !model || typeof model.id !== 'string' || typeof model.label !== 'string') ||
      !body.models.some(model => model.id === body.model) || !Number.isSafeInteger(body.pending) || body.pending < 0 ||
      (body.error !== null && typeof body.error !== 'string')) {
    throw new Error('Invalid session naming settings.');
  }
  return body;
}
