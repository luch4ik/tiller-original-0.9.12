"""Capture real product navigation with nodriver; never inject transcript fixtures.

The reference's 1024x1536 frame is a 512x768 effective viewport at 2x.
Raw and edge metrics are diagnostics, not an automatic visual sign-off.
"""
import asyncio
import json
import os
from datetime import datetime, timezone
from pathlib import Path

import nodriver as uc
import numpy as np
from PIL import Image, ImageFilter

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "artifacts/oneshot-20260905/visual-web"
KIT = ROOT / "oneshot-kit-2026-09-05/mockups"
OVERRIDES = {
    "08-turn-running": "c01-turn-running", "09-turn-resolved": "c02-turn-resolved",
    "10-terminal-steering": "c07-terminal-hybrid", "11-inline-permission": "c04-inline-permission",
    "12-inline-clarification": "c08-clarification-hybrid", "38-artifact-retry": "c09-artifact-precise",
}


async def evaluate(tab, expression):
    """Fail on JS exceptions and preserve false/null (nodriver's wrapper doesn't)."""
    result, error = await tab.send(uc.cdp.runtime.evaluate(
        expression=expression, return_by_value=True, await_promise=True,
    ))
    if error is not None:
        raise AssertionError(f"Browser evaluation failed: {error.text}")
    return result.value


async def wait_for(tab, expression, timeout=5):
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        if await evaluate(tab, expression) is True:
            return
        await asyncio.sleep(.05)
    diagnostics = await evaluate(tab, "({focus:document.activeElement?.getAttribute('aria-label'), dialogs:Array.from(document.querySelectorAll('dialog')).map(d=>({open:d.open,modal:d.matches(':modal'),label:d.getAttribute('aria-label')}))})")
    raise AssertionError(f"Timed out: {expression}; {diagnostics}")


async def click(tab, selector):
    await wait_for(tab, f"!!document.querySelector({json.dumps(selector)})")
    point = await evaluate(tab, f"(() => {{ const r = document.querySelector({json.dumps(selector)}).getBoundingClientRect(); return {{x:r.x+r.width/2, y:r.y+r.height/2}}; }})()")
    for kind in ("mousePressed", "mouseReleased"):
        await tab.send(uc.cdp.input_.dispatch_mouse_event(
            type_=kind, x=point["x"], y=point["y"], button=uc.cdp.input_.MouseButton.LEFT, click_count=1))


def compare(reference, capture):
    with Image.open(reference) as ref, Image.open(capture) as actual:
        if ref.size != actual.size:
            return {"error": f"viewport mismatch: reference {ref.size}, capture {actual.size}"}
        a, b = np.asarray(ref.convert("RGB"), dtype=float), np.asarray(actual.convert("RGB"), dtype=float)
        ae = np.asarray(ref.convert("L").filter(ImageFilter.FIND_EDGES)) > 24
        be = np.asarray(actual.convert("L").filter(ImageFilter.FIND_EDGES)) > 24
        union = np.logical_or(ae, be).sum()
        return {"rgb_mae_0_255": round(float(np.abs(a-b).mean()), 3),
                "edge_iou": round(float(np.logical_and(ae, be).sum() / max(1, union)), 5)}


async def main():
    OUT.mkdir(parents=True, exist_ok=True)
    manifest = []
    for reference in sorted((KIT / "B-38-screens").glob("*.png")):
        sid = reference.stem
        target = KIT / "C-10-final-chat-states" / (OVERRIDES[sid] + ".png") if sid in OVERRIDES else reference
        manifest.append({"screen_id": sid, "reference_image": str(target.relative_to(ROOT)),
                         "implementation_route_or_state": None, "capture_image": None,
                         "viewport": {"width": 1024, "height": 1536, "css_width": 512, "css_height": 768, "device_scale_factor": 2},
                         "comparison_metric": None, "status": "NOT_CAPTURED",
                         "notes_if_dynamic_truth_differs": "No verification claim until reached in the real application."})
    checks = {"started_at": datetime.now(timezone.utc).isoformat(), "status": "RUNNING", "checks": []}
    browser = await uc.start(headless=True, browser_executable_path="/opt/google/chrome/chrome")
    try:
        tab = await browser.get(os.environ.get("TILLER_QC_URL", "http://127.0.0.1:5174"))
        await tab.send(uc.cdp.emulation.set_device_metrics_override(width=512, height=768, device_scale_factor=2, mobile=False))
        await evaluate(tab, "document.fonts.ready.then(() => true)")
        assert await evaluate(tab, "false") is False, "Probe must preserve false"
        try:
            await evaluate(tab, "(() => { throw new Error('probe self-check'); })()")
        except AssertionError:
            pass
        else:
            raise AssertionError("Probe must reject JavaScript exceptions")
        checks["checks"].append("probe preserves false and rejects JavaScript exceptions")

        async def capture(sid, state, notes):
            await asyncio.sleep(.6)
            path = OUT / (sid + ".png")
            await tab.save_screenshot(str(path))
            record = next(row for row in manifest if row["screen_id"] == sid)
            record.update(implementation_route_or_state=state, capture_image=str(path.relative_to(ROOT)),
                          comparison_metric=compare(ROOT / record["reference_image"], path),
                          status="CAPTURED_REVIEW_REQUIRED", notes_if_dynamic_truth_differs=notes)
            print(sid, json.dumps(record["comparison_metric"]))

        await wait_for(tab, "!!document.querySelector('#helm-token')", timeout=15)
        await capture("01-gate", "Fresh browser → Gate", "Local candidate origin; truthful one-time exchange copy replaces the reference's inaccurate token-storage claim.")
        token = os.environ.get("TILLER_QC_SESSION")
        if token:
            # A previously observed session may be reused between capture runs.
            # It is scoped by the server, never the raw permanent bearer.
            await tab.send(uc.cdp.network.set_cookie(name="tiller_session", value=token,
                url=os.environ.get("TILLER_QC_URL", "http://127.0.0.1:5174"), http_only=True, same_site=uc.cdp.network.CookieSameSite.LAX))
            await tab.reload()
            await asyncio.sleep(.3)
        else:
            await click(tab, "#helm-token")
            await tab.send(uc.cdp.input_.insert_text(text=os.environ["TILLER_TOKEN"]))
            await click(tab, ".gate__go")
        await wait_for(tab, "!!document.querySelector('.topbar')", timeout=30)
        await capture("06-new-thread", "Authenticated → New thread", "Actual configured model and real suggestions; no fixture conversation.")
        await evaluate(tab, "window.qcOpener = document.querySelector('[aria-label=\"Open navigation\"]'); window.qcOpener.focus()")
        assert await evaluate(tab, "document.activeElement === window.qcOpener") is True
        await tab.send(uc.cdp.input_.dispatch_key_event(type_="keyDown", key="Enter", code="Enter", windows_virtual_key_code=13, text="\r", unmodified_text="\r"))
        await tab.send(uc.cdp.input_.dispatch_key_event(type_="keyUp", key="Enter", code="Enter", windows_virtual_key_code=13))
        await wait_for(tab, "!!document.querySelector('dialog[open]')")
        assert await evaluate(tab, "document.querySelector('dialog[open]').matches(':modal')") is True
        await capture("03-drawer", "App bar → Open navigation", "Actual server/thread inventory; session identity shown without an invented user profile.")
        # Prove native dialog focus containment with actual keyboard events.
        await evaluate(tab, "Array.from(document.querySelectorAll('dialog[open] button')).filter(b => !b.disabled).at(-1).focus()")
        for modifiers in (0, 8):
            for _ in range(30):
                await tab.send(uc.cdp.input_.dispatch_key_event(type_="keyDown", key="Tab", code="Tab", windows_virtual_key_code=9, modifiers=modifiers))
                await tab.send(uc.cdp.input_.dispatch_key_event(type_="keyUp", key="Tab", code="Tab", windows_virtual_key_code=9, modifiers=modifiers))
                await asyncio.sleep(.03)
                assert await evaluate(tab, "document.querySelector('dialog[open]')?.contains(document.activeElement) === true") is True, "Focus escaped drawer"
        await tab.send(uc.cdp.input_.dispatch_key_event(type_="keyDown", key="Escape", code="Escape", windows_virtual_key_code=27))
        await tab.send(uc.cdp.input_.dispatch_key_event(type_="keyUp", key="Escape", code="Escape", windows_virtual_key_code=27))
        await asyncio.sleep(.4)
        assert await evaluate(tab, "!document.querySelector('dialog[open]')") is True, "Escape did not close drawer"
        print("focus_after_close", await evaluate(tab, "({tag:document.activeElement.tagName,label:document.activeElement.getAttribute('aria-label'),class:document.activeElement.className})"))
        assert await evaluate(tab, "document.activeElement === window.qcOpener") is True, "Focus did not return to opener"
        checks["checks"].append("drawer modal; 30 Tab + 30 Shift+Tab contained; Escape returns exact opener")
        # Repeat under normal and reduced-motion preferences, using pointer
        # dismissal too. No transcript or server state is injected.
        for reduced in (False, True):
            await tab.send(uc.cdp.emulation.set_emulated_media(features=[
                uc.cdp.emulation.MediaFeature(name="prefers-reduced-motion", value="reduce" if reduced else "no-preference")]))
            await click(tab, '[aria-label="Open navigation"]')
            await wait_for(tab, "!!document.querySelector('dialog[open]')")
            await asyncio.sleep(.6)
            await click(tab, 'dialog[open] [aria-label="Close"]')
            await asyncio.sleep(.6)
            assert await evaluate(tab, "!document.querySelector('dialog[open]') && document.activeElement === window.qcOpener") is True
        checks["checks"].append("drawer reopen + Close returns exact opener with normal/reduced-motion preference")
        await tab.send(uc.cdp.emulation.set_emulated_media(features=[uc.cdp.emulation.MediaFeature(name="prefers-reduced-motion", value="no-preference")]))
        await click(tab, '[aria-label="Settings"]')
        await wait_for(tab, "!!document.querySelector('dialog[open]')")
        await capture("21-settings-agent-calls", "App bar → Settings", "Actual settings. Calls settings parity is not yet complete.")
        checks["status"] = "COMPLETED"
        print("keyboard_checks", json.dumps(checks["checks"]))
    except Exception as error:
        checks.update(status="FAILED", error=str(error))
        raise
    finally:
        (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
        (OUT / "checks.json").write_text(json.dumps(checks, indent=2) + "\n")
        browser.stop()


if __name__ == "__main__":
    asyncio.run(main())
