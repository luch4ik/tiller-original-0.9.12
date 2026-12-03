#!/usr/bin/env python3
"""org.freedesktop.portal.FileChooser.OpenFile → JSON list of local paths.

Run by the Tiller desktop client so the attach picker is the desktop's own
(GTK backend here), not AWT's. argv[1] = "images" | "files"; argv[2] = title.
Prints [] when the dialog is cancelled; exits non-zero when the portal is
missing so the caller can fall back to the AWT dialog.
"""
import json
import os
import sys

import gi

gi.require_version("Gio", "2.0")
gi.require_version("GLib", "2.0")
from gi.repository import Gio, GLib  # noqa: E402

images_only = len(sys.argv) > 1 and sys.argv[1] == "images"
title = sys.argv[2] if len(sys.argv) > 2 else "Attach files"

bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
token = "tiller%d" % os.getpid()
handle = "/org/freedesktop/portal/desktop/request/%s/%s" % (bus.get_unique_name()[1:].replace(".", "_"), token)
loop = GLib.MainLoop()
picked = {"uris": None}


def on_response(_conn, _sender, _path, _iface, _signal, params):
    code, results = params.unpack()
    picked["uris"] = list(results.get("uris", [])) if code == 0 else []
    loop.quit()


bus.signal_subscribe(
    "org.freedesktop.portal.Desktop", "org.freedesktop.portal.Request", "Response",
    handle, None, Gio.DBusSignalFlags.NO_MATCH_RULE, on_response,
)
options = {
    "handle_token": GLib.Variant("s", token),
    "multiple": GLib.Variant("b", True),
    "accept_label": GLib.Variant("s", "Attach"),
}
if images_only:
    image_filter = ("Images", [(1, "image/*")])
    options["filters"] = GLib.Variant("a(sa(us))", [image_filter])
    options["current_filter"] = GLib.Variant("(sa(us))", image_filter)
bus.call_sync(
    "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop",
    "org.freedesktop.portal.FileChooser", "OpenFile",
    GLib.Variant("(ssa{sv})", ("", title, options)),
    GLib.VariantType("(o)"), Gio.DBusCallFlags.NONE, -1, None,
)
GLib.timeout_add_seconds(900, loop.quit)
loop.run()
if picked["uris"] is None:
    sys.exit(2)
print(json.dumps([GLib.filename_from_uri(uri)[0] for uri in picked["uris"] if uri.startswith("file://")]))
