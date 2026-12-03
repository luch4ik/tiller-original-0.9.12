"""Browser component QC against a running Vite server; all thread data is synthetic."""
import asyncio
from pathlib import Path
from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parents[1]
HTML = '''<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div>
<script type="module">
import RefreshRuntime from '/@react-refresh';
RefreshRuntime.injectIntoGlobalHook(window);
window.$RefreshReg$ = () => {}; window.$RefreshSig$ = () => type => type;
window.__vite_plugin_react_preamble_installed__ = true;
const sheetSource = await (await fetch('/src/components/Sheet.tsx')).text();
const reactUrl = sheetSource.split('"').find(value => value.includes('/react.js?'));
const React = (await import(reactUrl)).default;
const {createRoot} = (await import(reactUrl.replace('/react.js','/react-dom_client.js'))).default;
const {Sheet} = await import('/src/components/Sheet.tsx');
await import('/src/styles.css');
const h = React.createElement;
function Test() {
 const [open,setOpen] = React.useState(false);
 return h(React.Fragment,null,
  h('button',{id:'opener',onClick:()=>setOpen(true)},'Open threads'),
  h('main',{className:'hero'},h('h2',{className:'hero__title'},'tiller'),
    h('img',{className:'hero__liquid',src:'/assets/liquid-ribbon.png',alt:''}),
    h('p',null,'Component test · synthetic conversation history')),
  h(Sheet,{open,side:true,title:'Tiller',onClose:()=>setOpen(false)},
   h('button',{className:'row'},'New thread'),
   h('input',{className:'search','aria-label':'Search threads',placeholder:'Search threads'}),
   h('h3',{className:'list__label'},'Today'),
   ...['Review the changes','Plan the next release','Explore this project'].map(t=>h('button',{key:t,className:'row'},t))));
}
createRoot(document.getElementById('root')).render(h(Test));
</script></body></html>'''

async def main():
    out = ROOT / 'artifacts/liquid-20260909'
    out.mkdir(parents=True, exist_ok=True)
    async with async_playwright() as p:
        browser = await p.chromium.launch(executable_path='/opt/google/chrome/chrome', headless=True)
        for reduced in ['no-preference', 'reduce']:
            page = await browser.new_page(viewport={'width':390,'height':844}, reduced_motion=reduced)
            errors = []
            page.on('pageerror', lambda error: (errors.append(str(error)), print('Browser error:',error)))
            await page.route('**/liquid-component-qc', lambda route: route.fulfill(body=HTML, content_type='text/html'))
            await page.goto('http://127.0.0.1:5173/liquid-component-qc')
            await page.locator('#opener').click()
            await page.wait_for_function("document.querySelector('dialog')?.matches(':modal') && Math.abs(document.querySelector('.sheet').getBoundingClientRect().x) < 1")
            bounds = await page.locator('.sheet').bounding_box()
            assert abs(bounds['width'] - 327.6) < 1, bounds
            for _ in range(12):
                await page.keyboard.press('Tab')
                assert await page.evaluate("!!document.activeElement.closest('dialog')")
            for _ in range(12):
                await page.keyboard.press('Shift+Tab')
                assert await page.evaluate("!!document.activeElement.closest('dialog')")
            await page.screenshot(path=str(out / f'drawer-{reduced}.png'))
            await page.keyboard.press('Escape')
            await page.wait_for_function("!document.querySelector('dialog')")
            assert await page.locator('#opener').evaluate('(el)=>document.activeElement===el')
            await page.locator('#opener').click()
            await page.wait_for_function("document.querySelector('dialog')?.matches(':modal')")
            await page.mouse.click(380,400)
            await page.wait_for_function("!document.querySelector('dialog')")
            assert not errors, errors
            print(f'{reduced}: width, modal focus trap, Escape/focus restoration, scrim PASS')
            await page.close()
        await browser.close()

asyncio.run(main())
