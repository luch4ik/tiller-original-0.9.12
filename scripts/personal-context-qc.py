"""Synthetic settings UI checks; never enables collection in a real workspace."""
import asyncio
import nodriver as uc

async def main():
    browser = await uc.start(headless=True, browser_executable_path='/opt/google/chrome/chrome')
    try:
        tab = await browser.get('http://127.0.0.1:5187')
        async def js(code):
            result,error=await tab.send(uc.cdp.runtime.evaluate(expression=code,return_by_value=True,await_promise=True))
            assert not error,str(error)
            return result.value
        await asyncio.sleep(1)
        await js("""(async()=>{
          const source=await fetch('/src/main.tsx').then(r=>r.text());
          const dependency=name=>[...source.matchAll(/"([^" ]+)"/g)].map(m=>m[1]).find(path=>path.split('?')[0].endsWith('/'+name+'.js'));
          const React=(await import(dependency('react'))).default;
          const {createRoot}=(await import(dependency('react-dom_client'))).default;
          const {PersonalContextSettings}=await import('/src/components/PersonalContextSettings.tsx');
          const realFetch=window.fetch;
          window.fetch=(url,options)=>String(url).startsWith('/api/context/')?Promise.resolve(new Response(JSON.stringify({paused:false,events:0,lastSynced:null,deletionScope:'Context only; chats retained.',consent:Object.fromEntries(['diagnostics','activity','location','notifications','health','home'].map(c=>[c,{sync:false,ai:false,retentionDays:7,version:1}]))}),{status:200,headers:{'content-type':'application/json'}})):realFetch(url,options);
          document.body.innerHTML='<main id="fixture" style="max-width:640px;margin:16px auto;padding:16px"></main>';
          createRoot(document.getElementById('fixture')).render(React.createElement(PersonalContextSettings));
        })()""")
        await asyncio.sleep(.5)
        await (await tab.select('summary',timeout=3)).click()
        assert await js('document.querySelectorAll("input[type=checkbox]").length===6')
        assert await js('[...document.querySelectorAll("input[type=checkbox]")].every(e=>!e.checked)')
        assert await js('document.querySelectorAll("input[disabled]").length===5')
        for width in [390,1100]:
            await tab.send(uc.cdp.emulation.set_device_metrics_override(width=width,height=1100,device_scale_factor=1,mobile=width<500))
            await asyncio.sleep(.2)
            assert await js('document.documentElement.scrollWidth<=innerWidth')
            await tab.save_screenshot('/tmp/tiller-context-settings-'+str(width)+'.png')
        print('PASS synthetic: collection off; unavailable collectors disabled; settings fit 390/1100px')
    finally:
        browser.stop()

asyncio.run(main())
