"""Read-only browser checks of local candidate UI; no messages or device actions."""
import asyncio
import json
import re
import os
from pathlib import Path
import nodriver as uc

async def main():
    out = Path('/home/example/tiller/artifacts/chat-polish-20260910')
    out.mkdir(parents=True, exist_ok=True)
    browser = await uc.start(headless=True, browser_executable_path='/opt/google/chrome/chrome')
    try:
        tab = await browser.get(os.environ.get('TILLER_QC_URL', 'http://127.0.0.1:5173'))
        await tab.send(uc.cdp.emulation.set_device_metrics_override(width=412, height=860, device_scale_factor=1, mobile=True))
        async def js(code):
            value, error = await tab.send(uc.cdp.runtime.evaluate(expression=code, return_by_value=True, await_promise=True))
            if error: raise AssertionError('Browser evaluation failed')
            return value.value
        async def wait(code):
            for _ in range(120):
                if await js(code): return
                await asyncio.sleep(.1)
            await tab.save_screenshot(str(out / 'failure.png'))
            print(await js('({title:document.title, error:document.querySelector(".gate__error")?.textContent, composer:!!document.querySelector("textarea")})'))
            raise AssertionError('UI state timed out: ' + code)
        async def click(selector):
            node = await tab.select(selector, timeout=12)
            await node.click()
        await wait('!!document.querySelector("#helm-token")')
        token = os.environ['TILLER_QC_TOKEN']
        field = await tab.select('#helm-token', timeout=12)
        await field.send_keys(token)
        await click('.gate__go')
        await wait('!!document.querySelector(".composer__shell")')
        for reduced in [False, True]:
            await tab.send(uc.cdp.emulation.set_emulated_media(features=[uc.cdp.emulation.MediaFeature(name='prefers-reduced-motion', value='reduce' if reduced else 'no-preference')]))
            await click('button[aria-label="Attach files"]')
            await wait('!!document.querySelector("dialog[open] .attachment-option")')
            await asyncio.sleep(.3)
            assert await js('document.querySelector("dialog[open]").matches(":modal")')
            assert await js('document.querySelectorAll(".attachment-option").length === 2')
            await tab.save_screenshot(str(out / ('attachments-reduced.png' if reduced else 'attachments.png')))
            await tab.send(uc.cdp.input_.dispatch_key_event(type_='keyDown', key='Escape', code='Escape', windows_virtual_key_code=27))
            await wait('!document.querySelector("dialog[open]")')
            assert await js('document.activeElement?.getAttribute("aria-label") === "Attach files"')
        await click('[aria-label="Open navigation"]')
        await wait('!!document.querySelector("dialog[open]")')
        await js('Array.from(document.querySelectorAll("dialog[open] button")).find(b=>b.textContent.trim()==="Settings").click()')
        await wait('!!document.querySelector("select")')
        # Use the actual settings control and dispatch its normal change event.
        await js('(() => { const s = Array.from(document.querySelectorAll("select")).find(s=>Array.from(s.options).some(o=>o.value==="ru")); s.value="ru"; s.dispatchEvent(new Event("change",{bubbles:true})); })()')
        await wait('document.documentElement.lang === "ru"')
        await js('Array.from(document.querySelectorAll("button[role=switch]")).find(b=>b.textContent.includes("Показывать сеансы ноутбука")).click()')
        await wait('localStorage.getItem("tiller.showLaptopSessions") === "off"')
        await tab.save_screenshot(str(out / 'settings-ru.png'))
        requests = []
        tab.add_handler(uc.cdp.network.RequestWillBeSent, lambda event: requests.append(event.request.url))
        await tab.reload()
        await wait('!!document.querySelector(".composer__shell")')
        await asyncio.sleep(1)
        assert await js('document.documentElement.lang === "ru" && localStorage.getItem("tiller.showLaptopSessions") === "off"')
        assert not any('/api/suggestions' in url or '/api/claude/sessions' in url for url in requests), requests
        await click('[aria-label="Открыть меню"]')
        await wait('!!document.querySelector("dialog[open]")')
        assert await js('!document.querySelector("dialog[open]").textContent.includes("Удалённые сеансы")')
        print('PASS: attachment modal, Escape/focus restoration, normal/reduced motion, Russian and laptop settings survive reload; no laptop discovery or activity suggestions while disabled')
    finally:
        browser.stop()

asyncio.run(main())
