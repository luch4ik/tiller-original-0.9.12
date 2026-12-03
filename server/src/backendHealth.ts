/** Reachability only: never imply a provider completion succeeded. */
export async function checkBackend(url: string | undefined, request: typeof fetch = fetch) {
  if (!url) return { configured: false, reachable: false };
  const start = Date.now();
  try {
    const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    await response.body?.cancel();
    return { configured: true, reachable: response.ok, status: response.status, ms: Date.now() - start };
  } catch {
    return { configured: true, reachable: false, ms: Date.now() - start };
  }
}
