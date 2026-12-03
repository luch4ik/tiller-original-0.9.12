"""Candidate UI checks; no speech, messages, or hardware tool calls."""
import asyncio
import json
import subprocess
from pathlib import Path
import nodriver as uc

async def main():
    out=Path('/home/example/tiller/qa/inline-voice');out.mkdir(parents=True,exist_ok=True)
    token=subprocess.check_output(['node','--input-type=module','-e','import {sessionToken} from "./scripts/away-check.mjs";process.stdout.write(sessionToken())'],text=True)
    browser=await uc.start(headless=True,browser_executable_path='/opt/google/chrome/chrome')
    try:
        tab=await browser.get('http://127.0.0.1:5178')
        await tab.send(uc.cdp.network.set_cookie(name='tiller_session',value=token,url='http://127.0.0.1:5178',http_only=True))
        await tab.send(uc.cdp.emulation.set_device_metrics_override(width=393,height=852,device_scale_factor=1,mobile=True))
        await tab.reload()
        async def js(code):
            result,error=await tab.send(uc.cdp.runtime.evaluate(expression=code,return_by_value=True,await_promise=True))
            if error:raise AssertionError('Browser evaluation failed')
            return result.value
        async def wait(code):
            for _ in range(150):
                if await js(code):return
                await asyncio.sleep(.2)
            await tab.save_screenshot(str(out/'web-failure.png'))
            print(await js('({title:document.title,gate:!!document.querySelector("#helm-token"),root:document.querySelector("#root")?.childElementCount,voice:!!document.querySelector(".voice-dock")})'))
            raise AssertionError('Candidate state timed out')
        await wait('!!document.querySelector(".voice-dock__trigger")')
        await wait('!!document.querySelector(".voice-dock__hint")')
        await tab.save_screenshot(str(out/'web-hint.png'))
        for width,height in [(393,852),(320,640),(1280,900)]:
            await tab.send(uc.cdp.emulation.set_device_metrics_override(width=width,height=height,device_scale_factor=1,mobile=width<600))
            await js('document.querySelector(".voice-dock__trigger").click()')
            await wait('!!document.querySelector("#voice-controls select option[value=\"gpt-realtime\"]")')
            await asyncio.sleep(.35)
            assert await js('document.documentElement.scrollWidth<=innerWidth'),'Horizontal overflow'
            assert await js('document.querySelector(".composer__shell").getBoundingClientRect().bottom<=innerHeight+1'),'Composer clipped'
            assert await js('document.querySelector("#voice-controls").getBoundingClientRect().top>=0'),'Voice controls clipped'
            await tab.save_screenshot(str(out/f'web-expanded-{width}.png'))
            await js('document.querySelector(".voice-dock__trigger").click()')
            await wait('!document.querySelector("#voice-controls")')
        await tab.send(uc.cdp.emulation.set_emulated_media(features=[uc.cdp.emulation.MediaFeature(name='prefers-reduced-motion',value='reduce')]))
        await js('document.querySelector(".voice-dock__trigger").click()')
        await wait('!!document.querySelector("#voice-controls")')
        await tab.reload()
        await wait('!!document.querySelector(".voice-dock__trigger")')
        await asyncio.sleep(1)
        assert await js('!document.querySelector(".voice-dock__hint")'),'Hint repeated'
        print(json.dumps({'layouts':[393,320,1280],'composerVisible':True,'hintOnce':True,'reducedMotionOpen':True,'liveSpeechTested':False}))
    finally:browser.stop()

asyncio.run(main())
