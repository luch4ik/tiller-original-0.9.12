// Real candidate navigation only. No fixture transcripts, state injection, or
// network response replacement. Never change the user's display settings.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
const serial = process.env.ANDROID_SERIAL;
if (!serial) throw new Error('ANDROID_SERIAL is required');
const root = path.resolve(import.meta.dirname, '../../..');
const out = path.resolve(root, process.env.TILLER_VISUAL_OUT || 'artifacts/native-release-20260906/visual');
const pkg = 'online.luchik.helm.candidate';
mkdirSync(out, {recursive:true});
function run(cmd, args, timeout=45000) {
  const r=spawnSync(cmd,args,{encoding:'utf8',timeout});
  if(r.status!==0) throw new Error(`${cmd} failed (${r.status}): ${r.stderr?.slice(0,300)}`);
  return r.stdout;
}
const adb=(...a)=>run('adb',['-s',serial,...a]);
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const nodes=t=>[t,...(t.children||[]).flatMap(nodes)];
const labels=n=>nodes(n).flatMap(x=>[x.attributes?.text,x.attributes?.accessibilityText]).filter(Boolean);
function tree(){return JSON.parse(run(process.env.MAESTRO_BIN||'/home/example/.maestro/bin/maestro',
  ['--platform','android','--udid',serial,'hierarchy','--no-reinstall-driver']));}
async function tap(label) {
  const list=nodes(tree()).filter(n=>n.attributes?.clickable==='true'&&labels(n).includes(label));
  const node=list.at(-1);
  const b=node?.attributes?.bounds?.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
  if(!b) throw new Error(`No clickable semantic target: ${label}`);
  adb('shell','input','tap',String((+b[1]+ +b[3])/2),String((+b[2]+ +b[4])/2));
  await wait(500);
}
const overrides={'08-turn-running':'c01-turn-running','09-turn-resolved':'c02-turn-resolved',
  '10-terminal-steering':'c07-terminal-hybrid','11-inline-permission':'c04-inline-permission',
  '12-inline-clarification':'c08-clarification-hybrid','38-artifact-retry':'c09-artifact-precise'};
const kit='oneshot-kit-2026-09-05/mockups';
const manifest=readdirSync(path.join(root,kit,'B-38-screens')).filter(n=>n.endsWith('.png')).sort().map(file=>{
  const id=file.slice(0,-4);return {screen_id:id,reference_image:`${kit}/${overrides[id]?'C-10-final-chat-states/'+overrides[id]+'.png':'B-38-screens/'+file}`,
    implementation_route_or_state:null,capture_image:null,viewport:null,
    comparison_metric:null,status:'NOT_CAPTURED',notes_if_dynamic_truth_differs:'Not verified by this capture run.'};
});
async function capture(id,state,notes) {
  await wait(700);
  const t=tree();
  // Do not capture any onboarding screen, where misdirected input could expose credentials.
  if(labels(t).includes('Helm URL')) throw new Error('Authentication missing; capture refused');
  const shot=spawnSync('adb',['-s',serial,'exec-out','screencap','-p'],{timeout:15000});
  if(shot.status!==0) throw new Error('Framebuffer capture failed');
  const file=path.join(out,id+'.png');writeFileSync(file,shot.stdout);
  writeFileSync(path.join(out,id+'.json'),JSON.stringify(t,null,2));
  const entry=manifest.find(r=>r.screen_id===id);
  const metric=JSON.parse(run('python3',['-c',
    'import sys,json,numpy as np; from PIL import Image,ImageFilter; a=Image.open(sys.argv[1]); b=Image.open(sys.argv[2]);\nif a.size!=b.size: print(json.dumps({"status":"VIEWPORT_DIFFERS","reference_size":a.size,"capture_size":b.size})); sys.exit(0)\nx=np.asarray(a.convert("RGB"),dtype=float); y=np.asarray(b.convert("RGB"),dtype=float); e=np.asarray(a.convert("L").filter(ImageFilter.FIND_EDGES))>24; f=np.asarray(b.convert("L").filter(ImageFilter.FIND_EDGES))>24; print(json.dumps({"rgb_mae_0_255":round(float(np.abs(x-y).mean()),3),"edge_iou":round(float(np.logical_and(e,f).sum()/max(1,np.logical_or(e,f).sum())),5)}))',
    path.join(root,entry.reference_image),file]));
  const clickables=nodes(t).filter(n=>n.attributes?.clickable==='true');
  Object.assign(entry,{implementation_route_or_state:state,capture_image:path.relative(root,file),comparison_metric:metric,
    viewport:{size,density},status:'CAPTURED_REVIEW_REQUIRED',notes_if_dynamic_truth_differs:notes,
    accessibility_labels:{clickables:clickables.length,mute:clickables.filter(n=>!labels(n).length).length}});
  console.log(id,JSON.stringify(metric));
}
const size=adb('shell','wm','size'), density=adb('shell','wm','density');
try {
  adb('shell','am','force-stop',pkg);
  adb('shell','am','start','-W','-n',`${pkg}/online.luchik.helm.MainActivity`);
  await wait(1500);
  await tap('New thread');
  await capture('06-new-thread','Authenticated candidate startup','Live configured route; no invented user transcript or system chrome.');
  await tap('Open threads');
  await capture('03-drawer','Startup → drawer','Real thread inventory may load or fail; user identity is not fabricated.');
  await tap('recordings · reflections · memory');
  await capture('25-calls-analysis','Drawer → Calls → All','Actual device recording inventory. No analysis exists in this candidate state; no fabricated reflection summary.');
  await tap('Pending');
  await tap('Analyze all');
  if(!labels(tree()).includes('I have permission · Analyze'))throw new Error('Consent sheet not reached');
  await tap('Cancel');
  if(labels(tree()).includes('I have permission · Analyze'))throw new Error('Consent not dismissed');
  adb('shell','input','keyevent','4'); // Calls destination consumes Back.
  await tap('Settings');
  await capture('21-settings-agent-calls','Chat → Settings','Exact configured routes and preferences; no provider execution asserted.');
  adb('shell','input','keyevent','4');
} finally {
  writeFileSync(path.join(out,'manifest.json'),JSON.stringify(manifest,null,2));
  writeFileSync(path.join(out,'display-settings.txt'),adb('shell','wm','size')+adb('shell','wm','density'));
}
