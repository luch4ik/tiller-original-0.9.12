// Audio-only egress for private Tiller. Imported by model-broker.mjs.
export function privateAudio(cfg, fetcher = fetch) {
  const allowed = new Set(['whisper-large-v3', 'whisper-large-v3-turbo']);
  const reply = (res, status, body) => {
    res.writeHead(status, {'content-type':'application/json', 'cache-control':'no-store'});
    res.end(JSON.stringify(body));
  };
  return async (req, res) => {
    if (req.url !== '/v1/audio/transcriptions') return false;
    if (req.method !== 'POST') { reply(res, 405, {error:'POST required'}); return true; }
    const type = req.headers['content-type'] || '';
    if (!type.startsWith('multipart/form-data;')) { reply(res, 415, {error:'Audio multipart required'}); return true; }
    let size = 0; const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > 31 * 1024 * 1024) { reply(res, 413, {error:'Audio exceeds 30 MiB'}); return true; }
      chunks.push(c);
    }
    let incoming;
    try { incoming = await new Response(Buffer.concat(chunks), {headers:{'content-type':type}}).formData(); }
    catch { reply(res, 400, {error:'Malformed audio upload'}); return true; }
    const model = incoming.get('model');
    const file = incoming.get('file');
    if (!allowed.has(model)) { reply(res, 400, {error:'Unsupported transcription model'}); return true; }
    if (!file || typeof file === 'string' || !file.size || file.size > 30 * 1024 * 1024) {
      reply(res, 400, {error:'Audio file required (up to 30 MiB)'}); return true;
    }
    // Rebuild the form: never forward arbitrary fields, URLs, or extra files.
    const form = new FormData();
    form.append('model', model);
    form.append('file', file, 'recording.' + (/\.(m4a|mp3|wav|ogg|webm|flac|mp4)$/i.exec(file.name)?.[1]?.toLowerCase() || 'm4a'));
    const language = incoming.get('language');
    if (language != null && (typeof language !== 'string' || !/^[a-z]{2,3}$/.test(language))) {
      reply(res, 400, {error:'Invalid speech language'}); return true;
    }
    if (language) form.append('language', language);
    // Omitted language means auto-detection, never forced English.
    try {
      const upstream = await fetcher(cfg.url + '/audio/transcriptions', {
        method:'POST', redirect:'error', headers:{authorization:'Bearer ' + cfg.upstreamKey},
        body:form, signal:AbortSignal.timeout(120000),
      });
      if (!upstream.ok) { reply(res, 502, {error:'Transcription provider unavailable', status:upstream.status}); return true; }
      const body = await upstream.json();
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) { reply(res, 422, {error:'No speech detected'}); return true; }
      reply(res, 200, {text});
    } catch { reply(res, 502, {error:'Transcription provider unavailable'}); }
    return true;
  };
}
