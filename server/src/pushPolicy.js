/** Shared app/broker policy: only browser push services, never general HTTPS. */
export function pushEndpointAllowed(endpoint) {
  if(typeof endpoint!=='string'||endpoint.length>4096)return false;
  try {
    const u=new URL(endpoint);
    if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash)return false;
    return ['fcm.googleapis.com','android.googleapis.com','updates.push.services.mozilla.com','push.services.mozilla.com'].includes(u.hostname)
      || ['.push.apple.com','.notify.windows.com','.push.services.mozilla.com'].some(s=>u.hostname.endsWith(s));
  }catch{return false;}
}
