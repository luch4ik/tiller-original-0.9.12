"""Isolated, synthetic shader QA. No microphone, credentials, or workspace writes."""
import asyncio
import json
import nodriver as uc

async def main():
    browser = await uc.start(headless=True, browser_executable_path='/opt/google/chrome/chrome', browser_args=['--enable-unsafe-swiftshader'])
    try:
        tab = await browser.get('http://127.0.0.1:5186')
        await tab.send(uc.cdp.emulation.set_device_metrics_override(width=1000, height=450, device_scale_factor=1, mobile=False))
        async def js(code):
            result, error = await tab.send(uc.cdp.runtime.evaluate(expression=code, return_by_value=True, await_promise=True))
            if error:
                raise AssertionError(str(error))
            return result.value
        result = await js('''(async()=>{
          const {createVoiceShader}=await import('/src/lib/voiceShader.ts');
          document.body.innerHTML='';document.body.style.cssText='margin:0;background:#101014;color:#eee;font:16px system-ui;display:flex;gap:24px;padding:40px';
          for(const [label,input,output] of [['Ready',0,0],['Listening',.65,0],['Speaking',0,.85]]){
            const panel=document.createElement('section');const canvas=document.createElement('canvas');canvas.width=256;canvas.height=256;
            panel.append(canvas,document.createTextNode(label));document.body.append(panel);
            const renderer=createVoiceShader(canvas);if(!renderer)throw Error('Shader compilation failed');renderer.draw(2.5,input,output,.35,0);
            const gl=canvas.getContext('webgl');if(gl.getError()!==gl.NO_ERROR)throw Error('WebGL error');
          } return {shaderCompiled:true,states:3,syntheticAudio:true};
        })()''')
        await tab.save_screenshot('/tmp/tiller-voice-shader.png')
        await js('''(async()=>{
          const source=await fetch('/src/main.tsx').then(r=>r.text());
          const dependency=name=>[...source.matchAll(/"([^" ]+)"/g)].map(m=>m[1]).find(path=>path.split('?')[0].endsWith('/'+name+'.js'));
          const React=(await import(dependency('react'))).default;
          const {createRoot}=(await import(dependency('react-dom_client'))).default;
          const {VoiceVortex}=await import('/src/components/VoiceVortex.tsx');
          document.body.innerHTML='<div id="fixture" style="width:128px;height:128px"></div>';
          window.qaRoot=createRoot(document.getElementById('fixture'));
          window.qaSamples=0;qaRoot.render(React.createElement(VoiceVortex,{active:true,phase:'Speaking',levels:()=>{qaSamples++;return {input:0,output:.8,brightness:.3};}}));
        })()''')
        await asyncio.sleep(1)
        assert await js('document.querySelector("canvas")?.dataset.renderer==="shader"'), 'Shader fell back'
        first = await js('qaSamples')
        await asyncio.sleep(1)
        frames = await js('qaSamples') - first
        assert 0 < frames <= 32, 'Unbounded or stopped frame clock'
        await tab.send(uc.cdp.emulation.set_emulated_media(features=[uc.cdp.emulation.MediaFeature(name='prefers-reduced-motion',value='reduce')]))
        await asyncio.sleep(.3)
        first = await js('qaSamples')
        await asyncio.sleep(.4)
        assert await js('qaSamples') == first, 'Reduced motion still ticks'
        await js('document.querySelector("canvas").getContext("webgl").getExtension("WEBGL_lose_context").loseContext()')
        await asyncio.sleep(.3)
        assert await js('!!document.querySelector("canvas") && !document.querySelector("canvas").dataset.renderer'), 'Missing context-loss fallback'
        await js('qaRoot.unmount()')
        result.update({'framesPerSecond':frames,'reducedMotionStops':True,'contextLossFallback':True})
        print(json.dumps(result))
    finally:
        browser.stop()

asyncio.run(main())
