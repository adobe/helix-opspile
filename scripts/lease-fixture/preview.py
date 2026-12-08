# Copyright 2026 Adobe. Licensed under the Apache License, Version 2.0.
"""CI only: capture the dialog from ui:dev fixture data; never use an existing browser."""
import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote
from urllib.request import Request, urlopen

if not os.getenv("GITHUB_ACTIONS") or sys.platform != "linux":
    sys.exit("This preview runs only on a disposable Linux Actions runner")


def call(url, data=None, method=None, timeout=15):
    body = json.dumps(data).encode() if data is not None else None
    request = Request(url, body, {"Content-Type": "application/json"}, method=method)
    with urlopen(request, timeout=timeout) as response:
        return json.load(response)


def ready(url):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            return call(url)
        except OSError:
            time.sleep(.2)
    raise RuntimeError("Preview did not start")


origin = "http://127.0.0.1:18385"
driver = "http://127.0.0.1:18386"
with tempfile.TemporaryDirectory() as profile:
    preview = subprocess.Popen(["node", "scripts/dev-ui.mjs", "--no-sim"],
                               env={**os.environ, "PORT": "18385"}, stdout=subprocess.DEVNULL)
    host = subprocess.Popen(["chromedriver", "--port=18386"], stdout=subprocess.DEVNULL)
    session = None
    try:
        rows = ready(origin + "/api/inbox?team=platform")["threads"]
        thread = next(r["thread"] for r in rows if r["channel_id"] == "C0ACMEAEM")
        ready(driver + "/status")
        caps = {"browserName": "chrome", "goog:chromeOptions": {"args": [
            "--headless", "--no-first-run", "--disable-background-networking",
            "--remote-debugging-pipe", "--user-data-dir=" + profile, "--window-size=1280,900"]}}
        # Starting Chromium on a cold Actions VM can outlast an ordinary WebDriver command.
        sid = call(driver + "/session", {"capabilities": {"alwaysMatch": caps}}, timeout=60)["value"]["sessionId"]
        session = driver + "/session/" + sid
        call(session + "/timeouts", {"implicit": 10000})
        # The thread in Platform ops' inbox (src/address.js): its platform, then the rest of its key.
        platform, _, rest = thread.partition(":")
        call(session + "/url", {"url": origin + "/inbox/team/platform/" + platform + "/-/" + quote(rest, safe=":@")})

        def element(selector):
            found = call(session + "/element", {"using": "css selector", "value": selector})["value"]
            return session + "/element/" + next(iter(found.values()))

        call(element("[data-lease-thread]") + "/click", {})
        call(element('dialog [data-act="enroll"]') + "/click", {})
        element('dialog [data-act="link"]')
        # The controls can be ready while the entering dialog is still transparent.
        call(session + "/execute/async", {"args": [], "script": """
            const done = arguments[0];
            requestAnimationFrame(async () => {
              const dialog = document.querySelector('dialog[aria-labelledby="lease-title"]');
              await Promise.allSettled(dialog.getAnimations().map(a => a.finished));
              requestAnimationFrame(() => done(true));
            });"""})
        image = call(element('dialog[aria-labelledby="lease-title"]') + "/screenshot")["value"]
        Path(sys.argv[1]).write_bytes(base64.b64decode(image))
    finally:
        if session:
            call(session, method="DELETE")
        host.terminate()
        preview.terminate()
        host.wait(timeout=10)
        preview.wait(timeout=10)
