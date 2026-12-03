import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {sendMediaBytes} from './mediaRange.js';

test('media supports Safari probes, seek, suffix and invalid ranges', async () => {
  const app = express();
  app.get('/media', (req,res) => { res.type('video/mp4'); sendMediaBytes(req,res,Buffer.from('0123456789')); });
  const server = app.listen(0,'127.0.0.1');
  await new Promise<void>(resolve => server.once('listening',resolve));
  const base = 'http://127.0.0.1:' + (server.address() as {port:number}).port + '/media';
  try {
    for (const [range,status,text,contentRange] of [
      ['bytes=0-1',206,'01','bytes 0-1/10'],
      ['bytes=7-',206,'789','bytes 7-9/10'],
      ['bytes=-3',206,'789','bytes 7-9/10'],
      ['bytes=8-99',206,'89','bytes 8-9/10'],
      ['bytes=10-',416,'','bytes */10'],
      ['bytes=-0',416,'','bytes */10'],
      ['bytes=3-1',416,'','bytes */10'],
      ['bytes=0-1,4-5',416,'','bytes */10'],
    ] as const) {
      const response = await fetch(base,{headers:{Range:range}});
      assert.equal(response.status,status,range);
      assert.equal(response.headers.get('content-range'),contentRange);
      assert.equal(response.headers.get('accept-ranges'),'bytes');
      assert.equal(await response.text(),text);
    }
    const whole = await fetch(base); assert.equal(whole.status,200);assert.equal(await whole.text(),'0123456789');
    const conditional = await fetch(base,{headers:{Range:'bytes=0-1','If-Range':'old'}});
    assert.equal(conditional.status,200);assert.equal(await conditional.text(),'0123456789');
  } finally { await new Promise<void>(resolve=>server.close(()=>resolve())); }
});
