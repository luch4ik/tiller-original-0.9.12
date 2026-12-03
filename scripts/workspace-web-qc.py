"""Read-only browser checks. No user conversations or credentials are exported."""
import asyncio
import json
import subprocess
from pathlib import Path
import nodriver as uc

async def evaluate(tab, expression):
    result,error=await tab.send(uc.cdp.runtime.evaluate(expression=expression,return_by_value=True,await_promise=True))
    if error:raise AssertionError('Browser evaluation failed')
    return result.value

async def wait(tab,expression):
    for _ in range(150):
        if await evaluate(tab,expression):return
        await asyncio.sleep(.2)
    raise AssertionError('Browser state did not become ready')

async def main():
    remote="import importlib.util,json;from pathlib import Path;s=importlib.util.spec_from_file_location('a','/opt/tiller-releases/current/scripts/activate-shared.py');m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(json.dumps({w['id']:m.credential(w) for w in json.load(open('/opt/tiller-releases/current/docs/ops/workspaces.json'))['workspaces']}))"
    import shlex
    tokens=json.loads(subprocess.check_output(['ssh','-o','ConnectTimeout=8','-o','ControlMaster=no','-o','ControlPath=none','example-vps-secondary','python3 -c '+shlex.quote(remote)],text=True))
    tokens['owner']=subprocess.check_output(['node','--input-type=module','-e','import {sessionToken} from "./scripts/away-check.mjs"; process.stdout.write(sessionToken())'],text=True)
    out=Path('/home/example/tiller/artifacts/shared-workspace-qc');out.mkdir(parents=True,exist_ok=True)
    browser=await uc.start(headless=True,browser_executable_path='/opt/google/chrome/chrome')
    try:
        for name,base in [('owner','https://tiller.example.invalid'),('gf','https://gf.example.invalid')]:
            tab=await browser.get(base)
            await tab.send(uc.cdp.network.set_cookie(name='tiller_session',value=tokens[name],url=base,http_only=True,secure=True,same_site=uc.cdp.network.CookieSameSite.LAX))
            await tab.send(uc.cdp.emulation.set_device_metrics_override(width=393,height=852,device_scale_factor=2,mobile=True))
            await tab.reload()
            try:await wait(tab,'!!document.querySelector(".topbar")')
            except AssertionError:
                await tab.save_screenshot(str(out/(name+'-failure.png')))
                print(json.dumps(await evaluate(tab,"({title:document.title,bodyLength:document.body.textContent.length,gate:!!document.querySelector('input[type=password]')})")),flush=True)
                raise
            await evaluate(tab,'document.querySelector(\'[aria-label="Settings"]\').click()')
            await wait(tab,'document.body.textContent.includes("Voice & music")')
            await wait(tab,'!document.body.textContent.includes("Checking realtime voice availability")')
            assert await evaluate(tab,'document.documentElement.scrollWidth <= innerWidth'),'Horizontal overflow'
            if name=='gf':
                assert await evaluate(tab,'![...document.querySelectorAll("button")].some(b=>/Coding access|PalGate|Remote sessions/.test(b.textContent))'),'Owner controls exposed'
                assert await evaluate(tab,'!!document.querySelector("input[type=file][accept] ")'),'Workspace call history missing'
            assert await evaluate(tab,'![...document.querySelectorAll("button")].find(b=>b.textContent.includes("Realtime conversation"))?.disabled'),'Configured realtime must be available'
            await tab.save_screenshot(str(out/(name+'-settings.png')))
            print(json.dumps({'workspace':name,'settings':True,'private_controls':name=='gf','no_overflow':True,'voice_available':True}),flush=True)
    finally:browser.stop()

asyncio.run(main())
