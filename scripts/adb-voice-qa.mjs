// Bounded semantic UI driver. Never prints onboarding credentials or raw trees.
import {execFileSync} from 'node:child_process';
import {sessionToken} from './away-check.mjs';
const adb='/home/example/android-sdk/platform-tools/adb';
const serial='10.0.0.7:36459';
const pkg='online.luchik.helm.voiceqa';
const run=(...args)=>execFileSync(adb,['-s',serial,...args],{encoding:'utf8',timeout:25000,stdio:['pipe','pipe','pipe']});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
function tree(){
 const raw=run('exec-out','uiautomator','dump','/dev/tty');
 return [...raw.matchAll(/<node ([^>]+)>?/g)].map(m=>Object.fromEntries([...m[1].matchAll(/([a-zA-Z_-]+)="([^"]*)"/g)].map(a=>[a[1],a[2]])));
}
function tapNode(n){if(!n)throw Error('Target missing'); const b=n.bounds.match(/[0-9]+/g).map(Number);run('shell','input','tap',String((b[0]+b[2])/2),String((b[1]+b[3])/2));}
function tap(label){const nodes=tree(); const n=nodes.find(n=>n.text===label||n['content-desc']===label);tapNode(n);}
function input(value){run('shell','input','keycombination','113','29');run('shell','input','keyevent','67');run('shell','input','text',"'"+value.replaceAll("'", "'\''")+"'");}
const action=process.argv[2];
try {
 if(action==='seed'){
  // Debug-only app sandbox, short-lived QA session. Production is untouched.
  run('shell','am','force-stop',pkg);
  run('shell','run-as',pkg,'mkdir','-p','shared_prefs');
  const xml='<map><string name="url">https://tiller.example.invalid</string><string name="token">'+sessionToken()+'</string></map>';
  execFileSync(adb,['-s',serial,'shell','run-as',pkg,'tee','shared_prefs/tiller.xml'],{input:xml,stdio:['pipe','pipe','pipe'],timeout:15000});
  run('shell','pm','grant',pkg,'android.permission.POST_NOTIFICATIONS');
  run('shell','am','start','-W','-n',pkg+'/online.luchik.helm.MainActivity');await pause(2000);
  const prefs=run('shell','run-as',pkg,'cat','shared_prefs/tiller.xml');
  console.log(JSON.stringify({qaSessionSeeded:true,encrypted:prefs.includes('secure.token.v1'),plaintextRemoved:!prefs.includes('name="token"')}));
 } else if(action==='onboard'){
  run('shell','am','start','-W','-n',pkg+'/online.luchik.helm.MainActivity');await pause(2000);
  let fields=tree().filter(n=>n.class==='android.widget.EditText');
  if(fields.length!==2)throw Error('Expected onboarding fields');
  tapNode(fields[0]);input('https://tiller.example.invalid');
  fields=tree().filter(n=>n.class==='android.widget.EditText');tapNode(fields[1]);input(sessionToken());
  run('shell','input','keyevent','4');tap('Connect');await pause(3000);
  console.log('Onboarding submitted; no credential logged');
 } else if(action==='tap') {tap(process.argv[3]);await pause(700);console.log('Tapped '+process.argv[3]);}
 else if(action==='assist') {run('shell','am','start','-W','-a','android.intent.action.ASSIST','-n',pkg+'/online.luchik.helm.MainActivity');await pause(1500);}
 else if(action==='ui') {
  console.log(JSON.stringify(tree().filter(n=>n.text||n['content-desc']).map(n=>({text:n.password==='true'?'[redacted]':n.text,description:n['content-desc'],bounds:n.bounds,enabled:n.enabled,checked:n.checked})),null,2));
 } else throw Error('Unknown action');
} catch { console.error('QA action failed; command details suppressed');process.exitCode=1; }
