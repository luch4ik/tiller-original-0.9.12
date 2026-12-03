"""Synthetic layout check; no live chat, microphone or device actions."""
import asyncio
import nodriver as uc

async def main():
    browser = await uc.start(headless=True, browser_executable_path='/opt/google/chrome/chrome')
    try:
        tab = await browser.get('http://127.0.0.1:5187')
        await asyncio.sleep(1)
        async def js(code):
            result, error = await tab.send(uc.cdp.runtime.evaluate(expression=code, return_by_value=True, await_promise=True))
            if error: raise AssertionError(str(error))
            return result.value
        await js('''(async()=>{
          const source=await fetch('/src/main.tsx').then(r=>r.text());
          const dependency=name=>[...source.matchAll(/"([^" ]+)"/g)].map(m=>m[1]).find(path=>path.split('?')[0].endsWith('/'+name+'.js'));
          const React=(await import(dependency('react'))).default;
          const {createRoot}=(await import(dependency('react-dom_client'))).default;
          const {Transcript}=await import('/src/components/Transcript.tsx');
          const {TopBar}=await import('/src/components/TopBar.tsx');
          const {INITIAL}=await import('/src/lib/store.ts');
          document.body.innerHTML='<div id="fixture" style="height:100dvh;display:flex;flex-direction:column"></div>';
          const root=createRoot(document.getElementById('fixture'));
          const state={...INITIAL,threadId:'hermes-fixture',threadName:'Portrait edit',runState:'running',activeItemId:'tool',activeTurnId:'turn',items:[
            {id:'user',type:'userMessage',content:[{type:'text',text:'Make the beard more untamed and shorten the face.'}]},
            {id:'reply',type:'agentMessage',text:'I’ll update the portrait while keeping the lighting and composition.'},
            {id:'tool',type:'dynamicToolCall',tool:'image_generate',status:'inProgress',updatedAtMs:Date.now()-12000,arguments:{prompt:'Portrait edit'}}]};
          const helm={state,conn:'online',capabilities:{owner:true},pendingDecisions:new Set(),newThread:()=>{},decide:()=>{}};
          window.draw=(running=true)=>{state.runState=running?'running':'idle';if(!running){state.activeItemId=null;state.items=state.items.map(i=>i.id==='tool'?{...i,status:'completed',completedAtMs:Date.now()-65000}:i);}root.render(React.createElement(React.Fragment,null,React.createElement(TopBar,{helm,onThreads:()=>{},onSettings:()=>{}}),React.createElement(Transcript,{helm,onPrefill:()=>{}})));};
          draw();
        })()''')
        for width in [390, 1100]:
            await tab.send(uc.cdp.emulation.set_device_metrics_override(width=width,height=800,device_scale_factor=1,mobile=width<500))
            await asyncio.sleep(.5)
            assert await js('document.querySelectorAll(".live-step").length===0')
            assert await js('document.querySelector(".tool-age")?.textContent.startsWith("Last updated")')
            assert await js('!document.querySelector(".topbar .live-step,.run-status")')
            assert await js('document.documentElement.scrollWidth<=innerWidth')
            await tab.save_screenshot(f'/tmp/tiller-inline-progress-{width}.png')
        await js('draw(false)')
        await asyncio.sleep(.2)
        assert await js('!document.querySelector(".live-step")')
        assert await js('document.querySelector(".tool-age")?.textContent==="Finished 1m ago"')
        print('PASS: per-tool activity/completion age, no running strip, 390/1100px no overflow')
    finally:
        browser.stop()

asyncio.run(main())
