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
        # The thread whose agent asked to read a page in a browser (scripts/dev-ui-fixtures.mjs).
        thread = next(r["thread"] for r in rows if r["channel_id"] == "C0ACMEAEM"
                      and call(origin + "/api/thread?thread=" + quote(r["thread"]))["browser_requests"])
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
        call(session + "/url", {"url": origin + "/inbox/@platform/" + platform + "/-/" + quote(rest, safe=":@")})

        def element(selector):
            found = call(session + "/element", {"using": "css selector", "value": selector})["value"]
            return session + "/element/" + next(iter(found.values()))

        def click(selector):
            # In the page: the first match may be hidden, or under the tour's toast.
            element(selector)
            call(session + "/execute/sync", {"args": [selector],
                                             "script": "document.querySelector(arguments[0]).click()"})

        # The sidebar, then the open request's card: Connect my browser, to the first step.
        click("[data-side-enter]")
        click('[data-browser-act="enroll"]')
        element('[data-browser-act="link"]')
        image = call(element('.bq[data-browser-request]') + "/screenshot")["value"]
        Path(sys.argv[1]).write_bytes(base64.b64decode(image))
    finally:
        if session:
            call(session, method="DELETE")
        host.terminate()
        preview.terminate()
        host.wait(timeout=10)
        preview.wait(timeout=10)
