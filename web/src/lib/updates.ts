/** Check the published web build without touching chat state or reloading. */
export async function checkWebUpdate(currentBuild: string | null, request: typeof fetch = fetch): Promise<'available' | 'current'> {
  if (!currentBuild) throw new Error('Build information unavailable');
  const response = await request('/version.json?check=' + Date.now(), {
    cache: 'no-store',
    credentials: 'same-origin',
    signal: AbortSignal.timeout(10_000),
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error('Update check failed');
  const manifest: unknown = await response.json();
  if (!manifest || typeof manifest !== 'object' || !('buildId' in manifest)
    || typeof manifest.buildId !== 'string' || !manifest.buildId.trim()) {
    throw new Error('Build information unavailable');
  }
  return manifest.buildId === currentBuild ? 'current' : 'available';
}
