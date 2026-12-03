// Local candidate only. Resolve editable parents from live Maestro semantics;
// never tap the separate visual label or print enrollment credentials.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const serial = process.env.ANDROID_SERIAL;
const token = process.env.TILLER_TOKEN;
if (!serial || !token) throw new Error('Set ANDROID_SERIAL and TILLER_TOKEN');
const pkg = 'online.luchik.helm.candidate';
const url = 'http://127.0.0.1:4174';
const out = path.resolve('artifacts/oneshot-20260905/device-candidate');
mkdirSync(out, { recursive: true });
function run(binary, args, label) {
  const r = spawnSync(binary, args, { encoding: 'utf8', timeout: 45000 });
  if (r.status !== 0) throw new Error(`${label} failed (status ${r.status}); command details withheld`);
  return r.stdout;
}
const adb = (...args) => run('adb', ['-s', serial, ...args], 'ADB operation');
function hierarchy() {
  return JSON.parse(run(process.env.MAESTRO_BIN || '/home/example/.maestro/bin/maestro',
    ['--platform', 'android', '--udid', serial, 'hierarchy', '--no-reinstall-driver'], 'Maestro hierarchy'));
}
function nodes(root) {
  return [root, ...(root.children || []).flatMap(nodes)];
}
function hasLabel(node, label) {
  return nodes(node).some(n => n.attributes?.accessibilityText === label);
}
function tap(node) {
  const r = node?.attributes?.bounds?.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
  if (!r) throw new Error('Required semantic target has no bounds');
  adb('shell', 'input', 'tap', String((+r[1] + +r[3]) / 2), String((+r[2] + +r[4]) / 2));
}
function field(root, label) {
  const found = nodes(root).filter(n => n.attributes?.class === 'android.widget.EditText' && hasLabel(n, label));
  if (found.length !== 1) throw new Error(`Expected one editable ${label} field; got ${found.length}`);
  return found[0];
}
function dismissPasswordSave(tree) {
  if (nodes(tree).some(n => n.attributes?.text === 'Save username and password to Samsung Pass?')) {
    const cancel = nodes(tree).find(n => n.attributes?.class === 'android.widget.Button' && n.attributes?.text === 'Cancel');
    tap(cancel); // Decline this save prompt without changing password-manager preferences.
    return hierarchy();
  }
  return tree;
}
function replace(text) {
  adb('shell', 'input', 'keycombination', '113', '29'); // Ctrl+A
  adb('shell', 'input', 'keyevent', '67');
  // adb joins shell arguments: quote explicitly, including literal apostrophes.
  adb('shell', 'input', 'text', "'" + text.replaceAll("'", "'\\''") + "'");
  if (/mInputShown=true/.test(adb('shell', 'dumpsys', 'input_method'))) {
    adb('shell', 'input', 'keyevent', '4'); // Only BACK when an IME consumes it.
  }
}
try {
  adb('reverse', 'tcp:4174', 'tcp:4174');
  adb('shell', 'am', 'start', '-W', '-n', `${pkg}/online.luchik.helm.MainActivity`);
  let tree = dismissPasswordSave(hierarchy());
  if (!hasLabel(tree, 'Open threads')) {
    tap(field(tree, 'Helm URL'));
    replace(url);
    tree = hierarchy();
    if (field(tree, 'Helm URL').attributes.text !== url) throw new Error('Exact URL replacement failed; enrollment not submitted');
    console.log('Exact candidate URL verified');
    tap(field(tree, 'token'));
    replace(token);
    tree = hierarchy();
    if (field(tree, 'Helm URL').attributes.text !== url) throw new Error('Focus moved to URL during token input; enrollment not submitted');
    const connect = nodes(tree).find(n => n.attributes?.clickable === 'true' && n.attributes?.enabled === 'true' && hasLabel(n, 'Connect'));
    if (!connect) throw new Error('Connect is not enabled');
    tap(connect);
    for (let i = 0; i < 4; i++) {
      tree = dismissPasswordSave(hierarchy());
      if (hasLabel(tree, 'Open threads') && hasLabel(tree, 'Settings')) break;
      await new Promise(r => setTimeout(r, 1500));
    }
  }
  if (!hasLabel(tree, 'Open threads') || !hasLabel(tree, 'Settings')) throw new Error('Authenticated shell was not reached');
  writeFileSync(path.join(out, 'authenticated-20260906.json'), JSON.stringify(tree, null, 2));
  const shot = spawnSync('adb', ['-s', serial, 'exec-out', 'screencap', '-p'], { timeout: 15000 });
  if (shot.status !== 0) throw new Error('Authenticated screenshot failed');
  writeFileSync(path.join(out, 'authenticated-20260906.png'), shot.stdout);
  console.log('Candidate authenticated shell verified; hierarchy + framebuffer saved');
} catch (error) {
  // Do not save onboarding trees/screenshots: misdirected input can expose a
  // credential in an unmasked URL field. Save only the bounded failure reason.
  writeFileSync(path.join(out, 'onboard-failure-20260906.txt'), String(error.message).replaceAll(token, '[REDACTED]'));
  console.error(String(error.message).replaceAll(token, '[REDACTED]'));
  process.exitCode = 1;
}
