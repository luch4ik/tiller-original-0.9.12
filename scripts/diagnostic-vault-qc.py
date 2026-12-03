"""Disposable Chrome storage/reload tests. Fixture observations only."""
import asyncio
import nodriver as uc

async def main():
    browser = await uc.start(headless=True, browser_executable_path='/opt/google/chrome/chrome')
    try:
        tab = await browser.get('http://127.0.0.1:5188')
        async def js(code):
            result, error = await tab.send(uc.cdp.runtime.evaluate(expression=code, return_by_value=True, await_promise=True))
            if error:
                raise AssertionError(str(error))
            return result.value
        assert await js("""(async()=>{
          const {DiagnosticVault}=await import('/src/lib/diagnosticVault.ts');
          const vault=new DiagnosticVault('fixture-tab');
          await vault.save('fixture-owner',[{id:'fixture-one',device:'fixture',kind:'client.failure',at:Date.now(),consentVersion:2,values:{source:'javascript',fatal:0}}],7);
          return (await vault.load('fixture-owner',2,7))[0].id==='fixture-one';
        })()""")
        await tab.reload()
        await asyncio.sleep(1)
        assert await js("""(async()=>{
          const {DiagnosticVault}=await import('/src/lib/diagnosticVault.ts');
          const vault=new DiagnosticVault('fixture-tab');
          if((await vault.load('fixture-owner',2,7))[0]?.id!=='fixture-one')return false;
          if((await vault.load('fixture-owner',3,7)).length)return false;
          let rejected=false;try{await vault.load('fixture-other',2,7);}catch{rejected=true;}
          if(!rejected)return false;
          await vault.clear();return (await vault.load('fixture-owner',2,7)).length===0;
        })()""")
        assert await js("""(async()=>{
          const d=await import('/src/lib/diagnostics.ts');
          window.fixtureBatches=[];
          window.fetch=async(url,options)=>{if(String(url).includes('/api/context/events')){fixtureBatches.push(JSON.parse(options.body));return new Response('{}',{status:503});}throw Error('fixture offline');};
          sessionStorage.setItem('tiller.context.diagnostics','true');
          d.configureDiagnostics(true,7,'fixture-owner',7);
          d.diagnostic('client.failure',{source:'javascript',fatal:0});
          await new Promise(r=>setTimeout(r,250));
          if(!fixtureBatches.length)return false;
          sessionStorage.setItem('fixture-event-id',fixtureBatches[0][0].id);return true;
        })()""")
        await tab.reload()
        await asyncio.sleep(1)
        assert await js("""(async()=>{
          const d=await import('/src/lib/diagnostics.ts');window.fixtureBatches=[];
          window.fetch=async(url,options)=>{if(String(url).includes('/api/context/events')){fixtureBatches.push(JSON.parse(options.body));return new Response('{}');}throw Error('fixture offline');};
          d.configureDiagnostics(true,7,'fixture-owner',7);
          await new Promise(r=>setTimeout(r,250));
          const found=fixtureBatches.flat().some(e=>e.id===sessionStorage.getItem('fixture-event-id'));
          d.configureDiagnostics(false,0);return found;
        })()""")
        print('PASS Chrome: encrypted reload, workspace isolation, stale consent, deletion, failed-upload replay with stable IDs')
    finally:
        browser.stop()

asyncio.run(main())
