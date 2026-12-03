"""Synthetic transcript; real speech/media APIs. No user messages exported."""
import asyncio
import json
import shlex
import subprocess
from pathlib import Path
import nodriver as uc

async def main():
    remote="import importlib.util,json;from pathlib import Path;s=importlib.util.spec_from_file_location('a','/opt/tiller-releases/current/scripts/activate-shared.py');m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(json.dumps({w['id']:m.credential(w) for w in json.load(open('/opt/tiller-releases/current/docs/ops/workspaces.json'))['workspaces']}))"
    tokens=json.loads(subprocess.check_output(['ssh','-o','ConnectTimeout=8','-o','ControlMaster=no','-o','ControlPath=none','example-vps-secondary','python3 -c '+shlex.quote(remote)],text=True))
    tokens['owner']=subprocess.check_output(['node','--input-type=module','-e','import {sessionToken} from "./scripts/away-check.mjs"; process.stdout.write(sessionToken())'],text=True)
    out=Path('/home/example/tiller/artifacts/workspace-speech-qc');out.mkdir(parents=True,exist_ok=True)
    browser=await uc.start(headless=True,browser_executable_path='/opt/google/chrome/chrome')
    async def js(tab,code):
        result,error=await tab.send(uc.cdp.runtime.evaluate(expression=code,return_by_value=True,await_promise=True,user_gesture=True))
        if error:raise AssertionError('Browser evaluation failed')
        return result.value
    async def wait(tab,code,seconds=25):
        for _ in range(seconds*5):
            if await js(tab,code):return
            await asyncio.sleep(.2)
        print(await js(tab,'({gate:!!document.querySelector("#helm-token"),topbar:!!document.querySelector(".topbar"),fixture:localStorage.getItem("tiller.threadId"),entryCount:document.querySelectorAll(".entry").length})'),flush=True)
        raise AssertionError('Browser speech state timed out: '+code)
    tabs={};paths={}
    try:
        for name,base in [('owner','https://tiller.example.invalid'),('gf','https://gf.example.invalid')]:
            tab=await browser.get(base);tabs[name]=tab
            await tab.send(uc.cdp.page.enable())
            await tab.send(uc.cdp.network.set_cookie(name='tiller_session',value=tokens[name],url=base,http_only=True,secure=True,same_site=uc.cdp.network.CookieSameSite.LAX))
            await tab.send(uc.cdp.emulation.set_device_metrics_override(width=393,height=852,device_scale_factor=2,mobile=True))
            await tab.send(uc.cdp.page.add_script_to_evaluate_on_new_document(source='''
              localStorage.setItem('tiller.threadId',JSON.stringify('hermes-speech-fixture'));
              localStorage.setItem('tiller.showLaptopSessions','off');
              const actualFetch=window.fetch.bind(window);
              window.fetch=async(input,options)=>{
                if(String(input)==='/api/rpc'){
                  const body=JSON.parse(options?.body||'{}');
                  if(body.method==='thread/resume' && body.params?.threadId==='hermes-speech-fixture')
                    return Response.json({result:{thread:{id:'hermes-speech-fixture',name:'Speech QA',turns:[{id:'qa',status:'completed',items:[{id:'qa-answer',type:'agentMessage',text:'Hello. שלום. Привет. This is a read aloud test.'}]}]}}});
                  if(body.method==='thread/list')return Response.json({result:{data:[]}});
                }
                return actualFetch(input,options);
              };
            '''))
            await tab.reload()
            await wait(tab,'!!document.querySelector(".entry")')
            await js(tab,'document.querySelector(".entry").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}))')
            await wait(tab,'[...document.querySelectorAll("button")].some(b=>b.textContent.includes("read this message aloud"))')
            await js(tab,'[...document.querySelectorAll("button")].find(b=>b.textContent.includes("read this message aloud")).click()')
            await wait(tab,'!!document.querySelector("audio")',100)
            await wait(tab,'document.querySelector("audio")?.readyState>=2',30)
            player=await js(tab,'(() => {const a=document.querySelector("audio");return {src:a.src,duration:a.duration,controls:a.controls};})()')
            assert player['duration']>0 and player['controls']
            paths[name]=player['src'].split('?path=',1)[1]
            assert await js(tab,'document.documentElement.scrollWidth<=innerWidth')
            await tab.save_screenshot(str(out/(name+'-audio.png')))
            await js(tab,'document.querySelector("audio").play().then(()=>true)')
            assert await js(tab,'!document.querySelector("audio").paused')
            await js(tab,'window.qaAudio=document.querySelector("audio");[...document.querySelectorAll("button")].find(b=>b.textContent==="Close audio").click()')
            await wait(tab,'!document.querySelector("audio")')
            assert await js(tab,'window.qaAudio.paused')
            statuses=await js(tab,'''(async()=>{const values=[];for(const body of [{text:' '},{text:'a'.repeat(3001)},{text:'hello',model:'other'},{text:'hello',voice:'custom'}])values.push((await fetch('/api/gen/speech',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})).status);return values;})()''')
            assert statuses==[400,400,400,400],statuses
            print(json.dumps({'workspace':name,'real_audio_decoded':True,'duration_seconds':round(player['duration'],2),'controls':True,'close':True,'invalid_requests_rejected':True}),flush=True)
        denied=await js(tabs['gf'],"fetch('/api/fs/media?path='+"+json.dumps(paths['owner'])+").then(r=>r.status)")
        assert denied in [403,404],denied
        print(json.dumps({'gf_cannot_read_owner_audio':True}),flush=True)
    finally:browser.stop()

asyncio.run(main())
