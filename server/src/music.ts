import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir, homedir} from 'node:os';
import {join} from 'node:path';
const exec = promisify(execFile);
let busy = false;

export function musicResult(value: unknown): {title: string | null; artist: string | null} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid recognition response.');
  const result = value as Record<string, unknown>;
  if ('error' in result || !('title' in result) || !('artist' in result) ||
      (result.title !== null && typeof result.title !== 'string') ||
      (result.artist !== null && typeof result.artist !== 'string')) throw new Error('Music recognition unavailable.');
  const title = typeof result.title === 'string' ? result.title.trim().slice(0, 300) || null : null;
  return {title, artist: title && typeof result.artist === 'string' ? result.artist.trim().slice(0, 300) || null : null};
}

/** Owner instance uses a dedicated interpreter; private instance uses its broker. */
export async function recognizeOwnerMusic(bytes: Buffer) {
  if (!bytes.length || bytes.length > 2 * 1024 * 1024) throw new Error('Clip too large or empty.');
  if (busy) throw new Error('Recognition busy.');
  busy = true;
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(),'tiller-music-'));
    const clip = join(directory,'clip.m4a');
    await writeFile(clip,bytes,{mode:0o600});
    const python = process.env.TILLER_MUSIC_PYTHON || join(homedir(),'.local/share/tiller-music/bin/python');
    const script = new URL('./music-recognize.py', import.meta.url).pathname;
    const {stdout} = await exec(python,[script,clip],{timeout:40000,maxBuffer:65536});
    return musicResult(JSON.parse(stdout));
  } finally { try { if(directory) await rm(directory,{recursive:true,force:true}); } finally { busy=false; } }
}

/** No user-selected URL, file path or provider credential crosses this boundary. */
export async function recognizeMusic(proxyUrl: string, bytes: Buffer, fetcher = fetch) {
  if (!bytes.length || bytes.length > 2 * 1024 * 1024) throw new Error('Record up to ten seconds of music (2 MiB maximum).');
  const response = await fetcher(proxyUrl + '/v1/music/recognize', {
    method: 'POST', headers: {'content-type':'application/octet-stream'},
    body: new Uint8Array(bytes), redirect:'error', signal:AbortSignal.timeout(45000),
  });
  if (!response.ok) throw new Error('Music recognition unavailable. Try again later.');
  return musicResult(await response.json());
}
