// Upload only a synthetic text fixture; never starts an agent run.
import { readFileSync } from 'node:fs';
import { UploadStore } from '../server/src/uploads.ts';
const env = readFileSync(process.env.HOME + '/.config/tiller/env', 'utf8');
for (const key of ['TILLER_HERMES_KEY', 'TILLER_HERMES_URL']) {
  const value = env.match(new RegExp('^' + key + '=(.*)$', 'm'))?.[1];
  if (value) process.env[key] = value.trim().replace(/^['"]|['"]$/g, '');
}
const { prepareHermesInput } = await import('../server/src/hermes.ts');
const store = new UploadStore('/home/example/tiller/tmp/attachment-qc');
const bytes = Buffer.from('Tiller upload verification. Synthetic fixture; no personal data.');
const file = store.put(bytes, 'tiller-qc.txt');
const output = await prepareHermesInput([{
  type: 'text', text: 'Attached file: [tiller-qc.txt](' + file.path + ')\nThis is a host-file reference;',
}], store);
if (!output.startsWith('(attachment: http')) throw new Error('No gateway attachment reference');
console.log(JSON.stringify({ gatewayAttachmentURL: true, bytes: bytes.length, agentRunStarted: false }));
