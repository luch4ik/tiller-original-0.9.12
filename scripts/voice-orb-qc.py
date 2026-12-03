"""Synthetic UI/motion checks: no microphone, credentials, or live workspace API."""
import asyncio
import json
import nodriver as uc

async def main():
    browser = await uc.start(headless=True, browser_executable_path='/opt/google/chrome/chrome')
    try:
        tab = await browser.get('http://127.0.0.1:5186')
        await tab.send(uc.cdp.emulation.set_device_metrics_override(width=1000, height=750, device_scale_factor=1, mobile=False))
        async def js(code):
            result, error = await tab.send(uc.cdp.runtime.evaluate(expression=code, return_by_value=True, await_promise=True))
            if error:
                raise AssertionError(str(error))
            return result.value
        await js('''(async()=>{
          const source=await fetch('/src/main.tsx').then(r=>r.text());
          const dependency=name=>[...source.matchAll(/"([^" ]+)"/g)].map(m=>m[1]).find(path=>path.split('?')[0].endsWith('/'+name+'.js'));
          const React=(await import(dependency('react'))).default;
          const {createRoot}=(await import(dependency('react-dom_client'))).default;
          const {DotOrb}=await import('/src/components/DotOrb.tsx');
          const {VoiceStage}=await import('/src/components/VoiceStage.tsx');
          document.body.innerHTML='<div id="fixture"></div>';
          window.qaRoot=createRoot(document.getElementById('fixture'));
          window.qaSamples=0;window.qaState='speaking';
          window.drawOrb=(state,active=true)=>{window.qaState=state;qaRoot.render(React.createElement(DotOrb,{size:220,state,active,levels:()=>{qaSamples++;return {input:.6,output:.8};}}));};
          window.drawGallery=()=>qaRoot.render(React.createElement('div',{style:{display:'flex',gap:16,padding:24}},...['connecting','listening','thinking','working','speaking','interrupted'].map(state=>React.createElement('section',{key:state},React.createElement(DotOrb,{size:140,state,levels:()=>({input:.7,output:.8})}),React.createElement('p',null,state)))));
          window.drawStage=(expanded,reduce=false)=>qaRoot.render(React.createElement(VoiceStage,{voice:{state:{active:true,phase:'Speaking',muted:false,audioBlocked:true,captions:[{id:'1',speaker:'You',text:'Tell me what changed today.',complete:true},{id:'2',speaker:'Tiller',text:'Your saved voice calls now survive a restart. You can open each call to read its captions. שלום עולם — this checks mixed-language wrapping too.',complete:false}]},orbState:'speaking',expanded,setExpanded:()=>{},starting:false,error:'',levels:()=>({input:0,output:.7}),stop:()=>{},mute:()=>{},playAudio:()=>{}}}));
          drawOrb('speaking');
        })()''')
        await asyncio.sleep(1)
        first = await js('qaSamples')
        await asyncio.sleep(1)
        frames = await js('qaSamples') - first
        assert 1 <= frames <= 65, f'Frame clock not bounded: {frames}'
        await tab.send(uc.cdp.emulation.set_emulated_media(features=[uc.cdp.emulation.MediaFeature(name='prefers-reduced-motion',value='reduce')]))
        await asyncio.sleep(.2)
        first = await js('qaSamples')
        await asyncio.sleep(.3)
        assert await js('qaSamples') == first, 'Reduced motion still reads the meter'
        await tab.send(uc.cdp.emulation.set_emulated_media(features=[]))
        await js("drawOrb('idle',false)")
        await asyncio.sleep(.2)
        first = await js('qaSamples')
        await asyncio.sleep(.3)
        assert await js('qaSamples') == first, 'Idle orb still ticks'
        await js('drawGallery()')
        await asyncio.sleep(1)
        await tab.save_screenshot('/tmp/tiller-orb-states.png')
        await tab.send(uc.cdp.emulation.set_device_metrics_override(width=390,height=844,device_scale_factor=1,mobile=False))
        await js('drawStage(true)')
        await asyncio.sleep(.5)
        assert await js('document.documentElement.scrollWidth <= 390'), 'Expanded voice overflow'
        assert await js("[...document.querySelectorAll('button')].some(b=>b.textContent==='Play audio')"), 'Autoplay recovery missing'
        await tab.save_screenshot('/tmp/tiller-voice-stage.png')
        await js('drawStage(false)')
        await asyncio.sleep(.5)
        assert await js('document.documentElement.scrollWidth <= 390'), 'Collapsed voice overflow'
        await tab.save_screenshot('/tmp/tiller-voice-bar.png')
        await js('qaRoot.unmount()')
        first = await js('qaSamples')
        await asyncio.sleep(.2)
        assert await js('qaSamples') == first, 'Unmount leaked frame loop'
        print(json.dumps({'syntheticAudio':True,'framesPerSecond':frames,'reducedMotionStops':True,'idleStops':True,'unmountStops':True,'mobileOverflow':False,'autoplayRecovery':True}))
    finally:
        browser.stop()

asyncio.run(main())
