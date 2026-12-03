import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const exec = promisify(execFile);

export function privateMusic() {
  let busy = false;
  return async (req,res) => {
    if (req.url !== '/v1/music/recognize') return false;
    const reply = (status, body) => { res.writeHead(status, {'content-type':'application/json','cache-control':'no-store'}); res.end(JSON.stringify(body)); };
    if (req.method !== 'POST') { reply(405,{error:'POST required'}); return true; }
    if (busy) { reply(429,{error:'Recognition busy'}); return true; }
    busy = true;
    let directory;
    try {
      let size = 0; const parts=[];
      for await (const part of req) {
        size += part.length;
        if (size > 2*1024*1024) { reply(413,{error:'Clip too large'}); return true; }
        parts.push(part);
      }
      if (!size) { reply(400,{error:'Empty clip'}); return true; }
      directory = await mkdtemp(join(tmpdir(),'tiller-music-'));
      const clip = join(directory,'clip.m4a');
      await writeFile(clip,Buffer.concat(parts),{mode:0o600});
      const {stdout} = await exec('/opt/tiller-music/bin/python', [fileURLToPath(new URL('./music-recognize.py', import.meta.url)),clip], {timeout:40000,maxBuffer:65536});
      const result = JSON.parse(stdout);
      reply(200,{title: typeof result.title === 'string' ? result.title.slice(0,300) : null, artist: typeof result.artist === 'string' ? result.artist.slice(0,300) : null});
    } catch { reply(503,{error:'Music recognition unavailable'}); }
    finally { if(directory) await rm(directory,{recursive:true,force:true}); busy = false; }
    return true;
  };
}
