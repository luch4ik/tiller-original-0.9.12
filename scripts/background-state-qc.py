"""Synthetic background-result states. No live user data."""
import asyncio
import nodriver as uc

async def main():
    browser=await uc.start(headless=True,browser_executable_path='/opt/google/chrome/chrome')
    try:
        tab=await browser.get('http://127.0.0.1:5187')
        await asyncio.sleep(1)
        async def js(code):
            result,error=await tab.send(uc.cdp.runtime.evaluate(expression=code,return_by_value=True,await_promise=True))
            assert not error,str(error)
            return result.value
        await js('''(async()=>{
          const source=await fetch('/src/main.tsx').then(r=>r.text());
          const dependency=name=>[...source.matchAll(/"([^" ]+)"/g)].map(m=>m[1]).find(path=>path.split('?')[0].endsWith('/'+name+'.js'));
          const React=(await import(dependency('react'))).default;
          const {createRoot}=(await import(dependency('react-dom_client'))).default;
          const {Item}=await import('/src/components/Item.tsx');
          document.body.innerHTML='<main id="fixture" style="max-width:640px;margin:32px auto;padding:16px"></main>';
          const states=['Background process finished (exit 0). This confirms process completion, not the success of every upstream job.','Background process failed (exit 1). The command was not restarted.','Tracking was interrupted; completion could not be verified. The command was not restarted.'];
          createRoot(document.getElementById('fixture')).render(React.createElement(React.Fragment,null,...states.map((s,i)=>React.createElement(Item,{key:i,item:{id:'job'+i,type:'agentMessage',text:'[Background job proc_abc123]\\n'+s+'\\n\\nOutput:\\nJob log and technical details'},active:false,instant:true}))));
        })()''')
        await asyncio.sleep(.5)
        assert await js('document.querySelectorAll(".background-receipt").length===3')
        assert await js('[...document.querySelectorAll(".background-receipt details")].every(d=>!d.open)')
        for width in [390,1100]:
            await tab.send(uc.cdp.emulation.set_device_metrics_override(width=width,height=850,device_scale_factor=1,mobile=width<500))
            await asyncio.sleep(.2)
            assert await js('document.documentElement.scrollWidth<=innerWidth')
            await tab.save_screenshot('/tmp/tiller-background-state-'+str(width)+'.png')
        await (await tab.select('summary',timeout=3)).click()
        assert await js('document.querySelector("details").open')
        print('PASS: finished, failed, interrupted; collapsed details expand; 390/1100px fit')
    finally:browser.stop()
asyncio.run(main())
