/** Bounded, idempotent receipt delivery. Tokens stay in memory, never localStorage.
 * A closed page can still lose unsent captions; acknowledged captions live server-side. */
export async function sendVoiceReceipt(path: 'transcript' | 'end', body: unknown, fetcher = fetch): Promise<boolean> {
  const payload = JSON.stringify(body);
  const keepalive = new TextEncoder().encode(payload).length < 48_000;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetcher('/api/realtime/' + path, {method:'POST', credentials:'same-origin',
        headers:{'content-type':'application/json'}, body:payload, keepalive, signal:AbortSignal.timeout(8_000)});
      if(response.ok)return true;
      if(response.status >= 400 && response.status < 500 && ![408,409,429].includes(response.status))return false;
    } catch { /* short transport retry, independent of the ended audio session */ }
    if(attempt < 2)await new Promise(resolve=>setTimeout(resolve, 500 * 2 ** attempt));
  }
  return false;
}
