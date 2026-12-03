/** Server-side feature boundary for dedicated, single-user chat instances. */
export const PRIVATE_STT_MODELS = ['whisper-large-v3', 'whisper-large-v3-turbo'] as const;
export function privateSttModelAllowed(model: string): boolean {
  return PRIVATE_STT_MODELS.some(allowed => allowed === model);
}
export function sharedHomeEndpoint(method: string, url: string): string | null {
  if ((method === 'GET' || method === 'POST') && url === '/api/tuya/ir') return '/shared/ir';
  if (method === 'GET' && url === '/api/tuya/devices') return '/shared/devices';
  if (method === 'POST' && url === '/api/tuya/command') return '/shared/command';
  if (method === 'GET' && /^\/api\/tuya\/shadow\/[a-z0-9]{20,25}$/.test(url)) return url.replace('/api/tuya/', '/shared/');
  if (method === 'GET' && url === '/api/home/gates') return '/shared/gates';
  if (method === 'POST' && url === '/api/home/gate/open') return '/shared/gate/open';
  return null;
}
/**
 * Whether a request path addresses the API in any spelling a router might
 * accept: other letter case, percent-escapes, doubled or back slashes. Only
 * paths that are not API in every spelling may pass as static GETs below; a
 * variant of an allowlisted route still has to match its exact form.
 */
export function apiPathVariant(url: string): boolean {
  let decoded: string;
  try { decoded = decodeURIComponent(url); } catch { return true; }
  return /^[/\\]+api(?:[/\\]|$)/i.test(decoded);
}
export function isolatedEndpoint(method: string, url: string, devices = false, gates = false): boolean {
  // These routes use this workspace's own store and Hermes gateway. No owner state is shared.
  if (method === 'GET' && url === '/api/automations') return true;
  if (method === 'POST' && ['/api/automations/devices', '/api/automations/events', '/api/automations/rules', '/api/automations/tool'].includes(url)) return true;
  if ((method === 'POST' || method === 'DELETE') && /^\/api\/automations\/rules\/[a-f0-9-]{36}$/.test(url)) return true;
  if (method === 'DELETE' && /^\/api\/automations\/devices\/[A-Za-z0-9_-]{1,100}$/.test(url)) return true;
  if (method === 'GET' && ['/api/context/status','/api/context/export'].includes(url)) return true;
  if (method === 'POST' && ['/api/context/settings','/api/context/events','/api/context/delete','/api/context/timeline','/api/context/retrieve','/api/context/remove'].includes(url)) return true;
  if (method === 'POST' && ['/api/realtime/transcript', '/api/tools/narrate'].includes(url)) return true;
  if (method === 'GET' && ['/api/realtime/workspace-progress', '/api/realtime/history'].includes(url)) return true;
  if (method === 'GET' && url === '/api/capabilities') return true;
  if (method === 'GET' && url === '/api/workspace') return true;
  if (method === 'GET' && ['/api/calls','/api/studio/reflect-presets'].includes(url)) return true;
  if (method === 'POST' && (url==='/api/studio/reflect-prepare'||new RegExp('^/api/calls/[a-f0-9-]{36}/thread$').test(url))) return true;
  if (method === 'GET' && url === '/api/push/key') return true;
  if (method === 'POST' && ['/api/push/subscribe','/api/push/unsubscribe'].includes(url)) return true;
  // Whether this workspace's own tab is in view: it only decides this helm's turn notifications.
  if (method === 'POST' && url === '/api/presence') return true;
  if (method === 'POST' && ['/api/hermes/default', '/api/realtime/workspace-turn', '/api/realtime/end'].includes(url)) return true;
  if (method === 'POST' && ['/api/upload', '/api/ping', '/api/realtime/ticket', '/api/realtime/call'].includes(url)) return true;
  if (method === 'GET' && url === '/api/realtime/models') return true;
  // Dictation is user-supplied audio, not access to owner files or tools.
  if (method === 'POST' && url === '/api/stt') return true;
  if (method === 'POST' && url === '/api/music/recognize') return true;
  if (method === 'POST' && url === '/api/gen/speech') return true;
  if (method === 'POST' && ['/api/gen/image','/api/gen/video'].includes(url)) return true;
  if (method === 'GET' && new RegExp('^/api/gen/video/[a-f0-9-]{36}$').test(url)) return true;
  if (method === 'GET' && url === '/api/studio/stt-models') return true;
  if (devices && ((method === 'GET' && url === '/api/tuya/events') || (url.startsWith('/api/tuya/') && sharedHomeEndpoint(method, url)))) return true;
  if (gates && url.startsWith('/api/home/') && sharedHomeEndpoint(method, url)) return true;
  if (!apiPathVariant(url)) return method === 'GET' || method === 'HEAD';
  if (method === 'GET' && ['/api/session', '/api/models', '/api/events', '/api/approvals', '/api/clarifies', '/api/fs/media', '/api/skills', '/api/peers', '/api/claude/sessions', '/api/deploy/status'].includes(url)) return true;
  return method === 'POST' && (['/api/session', '/api/session/refresh', '/api/rpc', '/api/deploy/prepare'].includes(url) || /^\/api\/(approvals|clarifies)\/\d+$/.test(url));
}
export function isolatedRpc(method: string, params: any): boolean {
  if(method==='command/exec')return Array.isArray(params?.command)&&params.command.length===4&&params.command[0]==='/usr/bin/env'&&params.command[1]==='bash'&&params.command[2]==='-lc'&&typeof params.command[3]==='string'&&params.command[3].length<=12000;
  if (method === 'thread/list') return true;
  if (method === 'thread/start') return (params?.engine == null || params.engine === 'hermes') && (params?.modelProvider == null || params.modelProvider === 'hermes');
  // turn/steer belongs here: it redirects the caller's own in-flight turn, which
  // is exactly the authority turn/start and turn/interrupt already grant. Its
  // absence was an oversight that left private helms unable to correct a reply
  // the owner's helm can correct.
  // thread/model/set re-pins the caller's own conversation; the model itself
  // is held to this instance's routes by the dispatcher, as for turn/start.
  return ['thread/resume', 'thread/archive', 'thread/name/set', 'thread/model/set', 'turn/start', 'turn/interrupt', 'turn/steer']
    .includes(method) && /^hermes-(?!.*\.\.)[A-Za-z0-9_.-]{1,128}$/.test(params?.threadId ?? '');
}
