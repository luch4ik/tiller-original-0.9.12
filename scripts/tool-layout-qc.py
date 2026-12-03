"""Adversarial tool-layout fixture: synthetic data, no live chat mutations."""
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
          const dep=name=>[...source.matchAll(/"([^" ]+)"/g)].map(m=>m[1]).find(p=>p.split('?')[0].endsWith('/'+name+'.js'));
          const React=(await import(dep('react'))).default;
          const {createRoot}=(await import(dep('react-dom_client'))).default;
          const {Item}=await import('/src/components/Item.tsx');
          document.body.innerHTML='<main id="fixture" style="width:100%;max-width:760px;margin:24px auto;padding:16px;box-sizing:border-box"><div class="turn__surface" id="items"></div></main>';
          const tools=['write_file','terminal','process','process'];
          createRoot(document.getElementById('items')).render(React.createElement(React.Fragment,null,...tools.map((tool,i)=>React.createElement(Item,{key:i,item:{id:'layout-'+i,type:'dynamicToolCall',tool,status:'completed',completedAtMs:Date.now()-65000,durationMs:92000,arguments:{command:'python3 -c '+('long_argument/'.repeat(80))+' שלום русский 日本語',path:'/workspace/'+('nested-path/'.repeat(60))},result:{output:'Result — שלום — русский — 日本語\\n'+('unbroken'.repeat(600))}},active:false,instant:true}))));
        })()''')
        await asyncio.sleep(.5)
        assert await js('document.querySelectorAll(".activity__row").length===4')
        assert await js('!document.querySelector(".activity__raw")')
        await js('document.querySelector(".activity__row").click()')
        await asyncio.sleep(.2)
        assert await js('document.querySelectorAll(".activity__raw .tool-call__section").length===2')
        assert await js('!document.querySelector(".activity__raw .tool-call__header")')
        for width in [320,390,768,1100]:
            await tab.send(uc.cdp.emulation.set_device_metrics_override(width=width,height=900,device_scale_factor=1,mobile=width<500))
            await asyncio.sleep(.2)
            assert await js('document.documentElement.scrollWidth<=innerWidth'),f'Page overflow: {width}'
            assert await js('''[...document.querySelectorAll('.activity__row,.activity__raw,.tool-call__section,.tool__detail')].every(e=>{const r=e.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+.5})'''),f'Child overflow: {width}'
            assert await js('''[...document.querySelectorAll('.tool__detail')].every(e=>e.scrollWidth<=e.clientWidth+1&&e.clientHeight<=240)'''),f'Unbounded evidence: {width}'
            await tab.save_screenshot(f'/tmp/tiller-tool-layout-{width}.png')
        print('PASS: 320/390/768/1100px, bounded multilingual/unbroken content, one disclosure, collapsed by default')
    finally:browser.stop()

asyncio.run(main())
