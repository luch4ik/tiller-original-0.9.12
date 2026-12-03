"""Synthetic autoload/retry QC, no user content or audio playback."""
import asyncio
import nodriver as uc

async def main():
    browser = await uc.start(headless=True, browser_executable_path='/opt/google/chrome/chrome')
    try:
        tab = await browser.get('http://127.0.0.1:5187')
        async def js(code):
            result, error = await tab.send(uc.cdp.runtime.evaluate(expression=code, return_by_value=True, await_promise=True))
            assert not error, str(error)
            return result.value
        await js('''(async()=>{
          const source=await fetch('/src/main.tsx').then(r=>r.text());
          const dependency=name=>[...source.matchAll(/"([^" ]+)"/g)].map(m=>m[1]).find(path=>path.split('?')[0].endsWith('/'+name+'.js'));
          const React=(await import(dependency('react'))).default;
          const {createRoot}=(await import(dependency('react-dom_client'))).default;
          const {Item}=await import('/src/components/Item.tsx');
          document.body.innerHTML='<main id="fixture"></main>';
          createRoot(document.getElementById('fixture')).render(React.createElement(Item,{item:{id:'media',type:'agentMessage',text:'[Video](/hermes-media/synthetic.mp4) [Image](/hermes-media/synthetic.png)'},active:false,instant:true}));
        })()''')
        await asyncio.sleep(.5)
        assert await js('document.querySelector("video")?.preload==="auto" && document.querySelector("video")?.playsInline && !document.querySelector("video")?.autoplay')
        assert await js('!!document.querySelector("img")?.src')
        await asyncio.sleep(4)
        assert await js('document.body.textContent.includes("Retry preview")')
        await tab.send(uc.cdp.emulation.set_device_metrics_override(width=390,height=800,device_scale_factor=1,mobile=True))
        assert await js('document.documentElement.scrollWidth<=innerWidth')
        print('PASS: images/videos autoload; inline controls; no autoplay; bounded retries and visible retry fallback')
    finally:
        browser.stop()

asyncio.run(main())
