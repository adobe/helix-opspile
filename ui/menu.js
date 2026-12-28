/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

/*
 * Your menu, behind your face and name at the right end of the header, the same on every page of
 * the inbox Worker, as the global `Menu` (its look in ui/spectrum.css). It runs right after the
 * page's <header>, whose `#menu` is empty, and the pages' addresses (`Address`), before
 * ui/header.js, which adds Appearance to it: it draws every section into `#menu` at once, those
 * that are not for everyone hidden until `init` knows who you are. Three columns under who you
 * are (on a narrow screen, one under the other):
 *
 * - you and your view: View as (the admin team: the inbox as someone else, read-only; the inbox
 *   switches in place, `viewAs`, any other page opens the inbox as them), Personal view (the
 *   expert view, the `expert` setting) and Following (ui/follow.js `menu()` fills it in);
 * - Notifications (mentions, your threads, this device's sound, the bells: views of the inbox,
 *   each opened from here or turned off; allowing them in this browser, the test and the
 *   troubleshooter, ui/notifyhelp.js), Thread Agent (its reasoning under the threads,
 *   everywhere and in the channel on screen, `channel`, which only the inbox has; your tools for
 *   agents, your MCP servers and your GitHub, in a dialog), Agents outside the inbox (your
 *   connected agents, in a dialog) and Translation;
 * - Appearance (ui/header.js), Keyboard (the page's own keys, `keys`, and the inbox's sheet of
 *   every shortcut, `shortcuts`, else a link to it, /inbox/@me#keys), Show me around (the
 *   inbox's tour, `tour`, else /inbox/@me#tour) and Log out.
 *
 * What the inbox does with a setting it does there (notifications are shown while an inbox is
 * open; the reasoning is under its threads), but each is set here on every page, and is the same
 * everywhere: they are yours (`settings` of GET /api/me, PUT /api/settings, src/settings.js),
 * changed at once here and then on the server, back as they were if that fails (`save`, which
 * tells the page, `changed`). Viewing as someone (`readonly`) shows none of them, and changes none.
 *
 * `Header.init(me, { menu })` starts it (`init`), with what the page adds:
 * `request(method, path, body)` (answering `{ ok, status, data }`), `say(text, action, opts)`
 * (a toast; `action` `{ label, run }`), `changed(settings, { before, patch, saved })`, `thread()`
 * (the open thread's key, where a sign-in comes back to), `channel()` (`{ id, label }`),
 * `bellLabel(b)`, `bellHref(b)`, `keys` (`[what, keys, title?]`), `shortcuts()`, `tour()`,
 * `viewAs(id)`, `opened(url, views)` (a click on a notification the service worker did not show),
 * `readonly`, `settings`.
 */
window.Menu = (() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
  const toNode = (html) => {
    const t = document.createElement('template');
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  };
  /** Your settings before you changed any (src/settings.js has the same). */
  const DEFAULTS = () => ({
    mentions: true, bells: [], traces: false, channelTraces: {}, postingDeclined: [],
  });
  const PERSONAL_VIEW = '~personal';
  const BELL = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path class="body" d="M4 11V7.2a4 4 0 0 1 8 0V11l1.2 1.5H2.8z"/><path d="M6.6 14.2a1.5 1.5 0 0 0 2.8 0" stroke-linecap="round"/></svg>';
  const TOUR_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M10.6 5.4L9.1 9.1 5.4 10.6 6.9 6.9z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>';
  const LOGOUT_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2.5H3.5v11H6M10 5l3 3-3 3M13 8H6.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const CHECK = '<span class="ck s2-check" aria-hidden="true"></span>';

  // ---- the keyboard's names ----------------------------------------------------------------
  // Shortcuts are written for a Mac; elsewhere ⌘ is Ctrl and ⌥ Alt, and the menu says so.
  const MAC = /mac|iphone|ipad/i.test(globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || '');
  /** A shortcut as this computer's keyboard names it: `⌘⇧K`, or `Ctrl+Shift+K`. */
  const keyLabel = (s, mac = MAC) => (mac ? s : s.replace(/[⌘⌥⇧]/g, (c) => `${{ '⌘': 'Ctrl', '⌥': 'Alt', '⇧': 'Shift' }[c]}+`).replace(/\+$/, ''));

  // ---- languages ---------------------------------------------------------------------------
  const LANGUAGE_NAMES = new Intl.DisplayNames(['en'], { type: 'language' });
  /** This browser's language, its primary subtag: what threads are translated into. */
  const readerLanguage = () => String(navigator.language || 'en').toLowerCase().split(/[-_]/)[0];
  /** A language's name, as the inbox says it ("Japanese"); `other` is "another language". */
  function languageName(code) {
    if (code === 'other') return 'another language';
    try { return LANGUAGE_NAMES.of(code) || code; } catch { return code; }
  }

  /** The menu's sections, as `#menu` holds them: hidden until they apply. */
  const MARKUP = `<div class="id"><span class="av" id="menuAv"></span><div><div class="nm" id="menuName"></div><div class="sub" id="menuEmail"></div></div></div>
    <div class="cols"><div class="col">
    <section id="asBox" hidden><h4><label for="as">View as</label></h4><select id="as"><option value="">Me</option></select>
      <p class="hint" id="asHint">Read-only.</p></section>
    <section id="expertBox" hidden><h4>Personal view</h4>
      <button class="item" id="expertView" role="switch" aria-checked="false">${CHECK}Expert view</button>
      <p class="hint">Every filter, and each thread's status, people and reactions.</p></section>
    <section id="followBox" hidden><h4>Following</h4><div id="followList"></div>
      <p class="hint" id="followHint"></p>
      <button class="item allow" id="followFind" aria-haspopup="dialog">Find something to follow</button></section>
    </div><div class="col">
    <section id="notifyBox" hidden><h4>Notifications</h4>
      <button class="item" id="notifyMentions" role="switch" aria-checked="true">${CHECK}When someone mentions me</button>
      <button class="item" id="notifyThreads" role="switch" aria-checked="true" title="Threads you posted in, were mentioned in or put 👀 on">${CHECK}When someone writes in my threads</button>
      <button class="item" id="notifySound" role="switch" aria-checked="false" title="On this device: a chime with each notification">${CHECK}Play a sound</button>
      <div id="bells"></div>
      <p class="hint" id="notifyHint"></p>
      <button class="item allow" id="notifyAllow" hidden>Allow notifications in this browser</button>
      <button class="item allow" id="notifyTest" hidden>Send a test notification</button>
      <button class="item allow" id="notifyFix" hidden aria-haspopup="dialog"></button></section>
    <section id="tracesBox" hidden><h4>Thread Agent</h4>
      <button class="item" id="tracesAll" role="switch" aria-checked="false">${CHECK}Show the agent's reasoning under threads</button>
      <div id="tracesHere" hidden><label class="hint" for="tracesChannel" id="tracesChannelLabel"></label><select id="tracesChannel">
        <option value="">As everywhere</option><option value="on">Shown</option><option value="off">Hidden</option></select></div>
      <p class="hint" id="tracesHint"></p>
      <button class="item allow" id="myTools" aria-haspopup="dialog" title="Your MCP servers and your GitHub, which you grant an agent in a thread">Your tools for agents</button></section>
    <section id="agentsBox" hidden><h4>Agents outside the inbox</h4>
      <button class="item allow" id="connectedAgents" aria-haspopup="dialog" title="The programs you let act as you in the inbox: see them, and disconnect each">Your connected agents</button></section>
    <section id="translateBox" hidden><h4>Translation</h4>
      <button class="item" id="translateOn" role="switch" aria-checked="true">${CHECK}<span id="translateLabel">Translate threads</span></button>
      <div id="translateList"></div>
      <p class="hint" id="translateHint"></p></section>
    </div><div class="col">
    <section id="keysBox"><h4>Keyboard</h4><dl class="keys" id="keys" hidden></dl>
      <button class="item" id="keysAll">All keyboard shortcuts</button></section>
    <section><button class="item" id="tourAgain">${TOUR_ICON}Show me around</button><a class="item" id="logout" href="/cdn-cgi/access/logout">${LOGOUT_ICON}Log out</a></section>
    </div></div>`;

  const state = {
    me: null, settings: null, readonly: false, as: null, people: null,
  };
  const cfg = {
    request: null,
    say: null,
    changed: null,
    thread: () => null,
    channel: null,
    bellLabel: null,
    bellHref: null,
    keys: [],
    shortcuts: null,
    tour: null,
    viewAs: null,
    opened: null,
  };
  let wired = false;

  /** Sends a request to /api (through ui/app.js's fetch), as the page does unless it says. */
  async function request(method, path, body) {
    if (cfg.request) return cfg.request(method, path, body);
    const res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
  }
  /** Says what happened: the page's toast, else ui/follow.js's. */
  function say(text, action = null, opts = {}) {
    if (cfg.say) { cfg.say(text, action, opts); return; }
    if (globalThis.Follow?.toast) Follow.toast(text, action?.run, action?.label);
  }

  // ---- your settings -------------------------------------------------------------------------

  /** Your settings with `patch` applied, as src/settings.js applies it. */
  function merged(before, patch) {
    const next = { ...before, ...patch };
    if (patch.channelTraces) {
      next.channelTraces = { ...before.channelTraces };
      for (const [id, on] of Object.entries(patch.channelTraces)) {
        if (on === null) delete next.channelTraces[id]; else next.channelTraces[id] = on;
      }
    }
    if (patch.postingDeclined) next.postingDeclined = [...new Set([...(before.postingDeclined || []), ...patch.postingDeclined])];
    return next;
  }
  function settle(next, info) {
    state.settings = next;
    render();
    cfg.changed?.(next, info);
  }
  /**
   * Changes settings at once here, then on the server; back as they were if that fails. As
   * src/settings.js: `channelTraces` changes the channels it names (null: as everywhere again),
   * `postingDeclined` adds the channels it lists. True once saved.
   */
  async function save(patch) {
    const before = state.settings;
    settle(merged(before, patch), { before, patch, saved: false });
    const res = await request('PUT', '/api/settings', patch).catch((e) => ({ ok: false, data: { error: e.message } }));
    if (res.ok) { settle(res.data, { before, patch, saved: true }); return true; }
    const tried = state.settings;
    settle(before, { before: tried, patch, saved: false });
    say(`Could not save your settings: ${res.data?.error || res.status}`);
    return false;
  }

  // ---- View as ---------------------------------------------------------------------------------

  function renderAs() {
    const box = $('asBox');
    box.hidden = !state.me?.admin;
    if (box.hidden) return;
    $('asHint').textContent = cfg.viewAs ? 'Read-only.' : 'Read-only, in the inbox.';
    $('as').value = state.as ? String(state.as) : '';
  }
  /** Whom you may view as: everyone but you, asked once, when the menu first opens. */
  async function loadPeople() {
    if (!state.me?.admin || state.people) return;
    state.people = [];
    const res = await request('GET', '/api/people').catch(() => null);
    if (!res?.ok) { state.people = null; return; }
    state.people = (res.data.people || []).filter((p) => p.id !== state.me.id);
    $('as').innerHTML = `<option value="">Me</option>${state.people.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}`;
    renderAs();
  }
  function wireAs() {
    $('as').onchange = () => {
      $('menu').hidePopover?.();
      const id = Number($('as').value) || null;
      if (cfg.viewAs) cfg.viewAs(id);
      else if (id) location.assign(Address.inboxHref({ query: [['as', String(id)]] }));
    };
  }

  // ---- Personal view ---------------------------------------------------------------------------

  /** The switch between the simple personal view and the expert view. */
  function renderExpert() {
    $('expertBox').hidden = state.readonly || !state.settings;
    $('expertView').setAttribute('aria-checked', String(state.settings?.expert === true));
  }
  function wireExpert() {
    $('expertView').onclick = () => save({ expert: state.settings.expert !== true });
  }

  // ---- Notifications ---------------------------------------------------------------------------

  const canNotify = () => 'Notification' in window;
  const allowed = () => canNotify() && Notification.permission === 'granted';
  /** Whether a notification would show here: allowed, and not while viewing as someone. */
  const notifying = () => !state.readonly && allowed();
  const viewName = (v) => (v === PERSONAL_VIEW ? 'Personal' : (state.me?.teams || []).find((t) => t.slug === v)?.name || v);
  /** A bell's name where the page has none of the inbox's filter cards: its view, its values. */
  function bellLabel(b) {
    if (cfg.bellLabel) return cfg.bellLabel(b);
    const parts = [
      ...Object.values(b.sel || {}).map((vs) => vs.join(' or ')),
      ...Object.values(b.not || {}).flatMap((vs) => vs.map((v) => `not ${v}`)),
    ];
    return parts.length ? `${viewName(b.view)}: ${parts.join(', ')}` : viewName(b.view);
  }
  /** A bell's view as an address: the inbox with its filters (`f.<card>`, `not.<card>`). */
  function bellHref(b) {
    if (cfg.bellHref) return cfg.bellHref(b);
    const query = [
      ...Object.entries(b.sel || {}).filter(([, vs]) => vs?.length).map(([id, vs]) => [`f.${id}`, vs.join('|')]),
      ...Object.entries(b.not || {}).filter(([, vs]) => vs?.length).map(([id, vs]) => [`not.${id}`, vs.join('|')]),
    ];
    return Address.inboxHref({ team: b.view === PERSONAL_VIEW ? null : b.view, query: query.length ? query : [['filters', 'none']] });
  }

  /** Asks the browser to allow notifications (only on a click). True if they are allowed. */
  async function askToNotify({ welcome = true } = {}) {
    if (!canNotify()) { say('This browser does not show notifications.'); return false; }
    const before = Notification.permission;
    if (before === 'default') await Notification.requestPermission().catch(() => {});
    renderNotify();
    if (Notification.permission === 'denied') say('Notifications are blocked for this site.', { label: 'How to allow them', run: () => openNotifyHelp('blocked') });
    const ok = Notification.permission === 'granted';
    // Just allowed: say so with one (and ask whether it showed).
    if (ok && before === 'default' && welcome) welcomeNote(true);
    return ok;
  }

  /** The notifications section of the user menu. */
  function renderNotify() {
    const box = $('notifyBox');
    box.hidden = state.readonly || !state.settings;
    if (box.hidden) return;
    const s = state.settings;
    $('notifyMentions').setAttribute('aria-checked', String(Boolean(s.mentions)));
    $('notifyThreads').setAttribute('aria-checked', String(Boolean(s.threads)));
    $('bells').innerHTML = (s.bells || []).map((b, i) => `<div class="bell">${BELL}<a href="${esc(bellHref(b))}" title="${esc(bellLabel(b))}">${esc(bellLabel(b))}</a><button type="button" data-unbell="${i}" title="Turn off notifications for this view" aria-label="Turn off notifications for ${esc(bellLabel(b))}">✕</button></div>`).join('');
    const perm = canNotify() ? Notification.permission : 'unsupported';
    const wanted = s.mentions || s.threads || s.bells?.length;
    $('notifyHint').textContent = {
      unsupported: 'This browser does not show notifications.',
      denied: 'Blocked. Allow notifications in this site\'s settings.',
      default: wanted ? 'Not allowed in this browser yet.' : '',
      granted: '',
    }[perm] || '';
    if (perm === 'granted') $('notifyHint').textContent = 'While the inbox is open.';
    $('notifyAllow').hidden = perm !== 'default';
    // The troubleshooter: a test once they are allowed, how to allow them while they are not.
    $('notifyTest').hidden = perm !== 'granted';
    $('notifyFix').hidden = !['denied', 'unsupported'].includes(perm);
    $('notifyFix').textContent = perm === 'denied' ? 'How to allow them again' : 'How to get them';
    $('notifySound').setAttribute('aria-checked', String(soundOn()));
  }
  function wireNotify() {
    // Allowed just now: the welcome once the switch is saved, as it may be the only one on.
    const toggle = (key) => async () => {
      const on = !state.settings[key];
      const unasked = on && canNotify() && Notification.permission === 'default';
      const ok = on && await askToNotify({ welcome: false });
      if (await save({ [key]: on }) && ok && unasked) welcomeNote(true);
    };
    $('notifyMentions').onclick = toggle('mentions');
    $('notifyThreads').onclick = toggle('threads');
    $('notifyAllow').onclick = () => askToNotify();
    $('notifyTest').onclick = () => sendTestNote();
    $('notifyFix').onclick = () => openNotifyHelp();
    $('notifySound').onclick = () => {
      localStorage.setItem(SOUND_KEY, soundOn() ? 'off' : 'on');
      renderNotify();
      unlockAudio();
      playChime();
    };
    $('bells').onclick = (e) => {
      const x = e.target.closest('[data-unbell]');
      if (!x) return;
      const bells = [...state.settings.bells];
      bells.splice(Number(x.dataset.unbell), 1);
      save({ bells });
    };
  }

  /**
   * The notifications' sound: /notify.mp3 (src/sound.js), which the page plays, as browsers do
   * not play a notification's own (macOS plays Chrome's only now and then), so the notifications
   * themselves are silent. Per device (localStorage `opspile.notify.sound`), off unless turned on:
   * a chime that macOS cannot mute, as it can a notification's own sound, is for who asked for it.
   * Browsers only let a page play sound once it was clicked or typed in: the audio starts on the
   * first click, and a page not clicked since it was loaded stays silent. Inboxes open in several
   * tabs play it once (a lock held for a moment). A short tone, if the sound does not load.
   */
  const SOUND_KEY = 'opspile.notify.sound';
  const soundOn = () => localStorage.getItem(SOUND_KEY) === 'on';
  let audio = null;
  let chime = null;
  function unlockAudio() {
    if (!audio && window.AudioContext) {
      audio = new AudioContext();
      chime = fetch('/notify.mp3', { redirect: 'error' })
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(r.status))))
        .then((b) => audio.decodeAudioData(b))
        .catch(() => null);
    }
    if (audio?.state === 'suspended') audio.resume().catch(() => {});
  }
  /** Two soft tones, a fifth apart: the sound when /notify.mp3 did not load. */
  function fallbackTone(t) {
    [[880, 0], [1320, 0.12]].forEach(([f, d]) => {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'triangle';
      osc.frequency.value = f;
      gain.gain.setValueAtTime(0, t + d);
      gain.gain.linearRampToValueAtTime(0.4, t + d + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, t + d + 0.9);
      osc.connect(gain).connect(audio.destination);
      osc.start(t + d);
      osc.stop(t + d + 0.95);
    });
  }
  function playChime({ always = false } = {}) {
    if (!audio || !(always || soundOn())) return;
    const run = async () => {
      if (audio.state === 'suspended') await audio.resume().catch(() => {});
      const buffer = await chime;
      const t = audio.currentTime + 0.02;
      if (!buffer) { fallbackTone(t); return; }
      const src = audio.createBufferSource();
      src.buffer = buffer;
      src.connect(audio.destination);
      src.start(t);
    };
    if (!navigator.locks) { run(); return; }
    navigator.locks.request('opspile:chime', { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      run();
      await new Promise((r) => { setTimeout(r, 1500); });
    }).catch(() => {});
  }

  // A page sees whether the browser allows notifications, not whether the system shows them: a
  // Mac keeps a banner off (System Settings, a Focus) while Chrome says "granted". So the menu
  // sends a test, with the chime, and asks whether a banner showed; if not, the dialog walks
  // through the system's settings (ui/notifyhelp.js says each step). While the browser blocks
  // them, the menu says how to allow them again. The first time the browser allows them, and
  // once on a device for a tab and once for the installed app, the inbox sends "Notifications are
  // on" and asks with a toast whether it showed. Not while viewing as someone else.

  /** Where a click on the test (or the welcome) goes: the inbox, which then knows it showed. */
  const TEST_URL = Address.inboxHref({ hash: { notify: 'seen' } });
  const WELCOMED_KEY = 'opspile.notify.welcomed';
  const permission = () => (canNotify() ? Notification.permission : 'unsupported');

  /**
   * Shows a notification through the service worker, so that a click on it opens `opts.data.url`
   * (src/pwa.js), else as the page's own. Throws if the browser does not take it.
   */
  async function deliverNote(title, opts) {
    let refused = null;
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      if (reg) { await reg.showNotification(title, opts); return; }
    } catch (e) {
      refused = e; // no service worker, or it refused: a plain one, below
    }
    let n;
    try {
      // Buttons are the service worker's only: a page's own notification with them is refused.
      const own = { ...opts };
      delete own.actions;
      n = new Notification(title, own);
    } catch (e) {
      // Where only the service worker may show them (Android), its reason is the one to tell.
      throw refused || e;
    }
    n.onclick = () => {
      window.focus();
      n.close();
      if (cfg.opened) cfg.opened(opts.data.url, opts.data.views);
      else location.assign(opts.data.url);
    };
  }

  /** The troubleshooter's dialog at step `name` (the browser's permission's, without). */
  function openNotifyHelp(name, extra = {}) {
    if (state.readonly) return null;
    $('menu')?.hidePopover?.();
    let dlg = document.querySelector('dialog.notifyhelp[open]');
    if (!dlg) {
      dlg = toNode(`<dialog class="notifyhelp" aria-labelledby="notifyhelp-title"><form method="dialog">
        <div class="top"><h2 id="notifyhelp-title"></h2><button class="close" aria-label="Close" title="Close (Esc)"><span class="s2-cross" aria-hidden="true"></span></button></div>
        <div class="nh-body"></div></form></dialog>`);
      dlg.addEventListener('click', (e) => {
        const act = e.target.closest('[data-nh]')?.dataset.nh;
        if (act) notifyHelpAct(dlg, act);
      });
      dlg.addEventListener('close', () => Dialog.remove(dlg));
      document.body.append(dlg);
      dlg.showModal();
    }
    showHelpStep(dlg, name || NotifyHelp.first(permission()), extra);
    return dlg;
  }
  function showHelpStep(dlg, name, extra = {}) {
    const { title, html } = NotifyHelp.step(name, { where: NotifyHelp.where(), origin: location.origin, ...extra });
    dlg.dataset.step = name;
    dlg.querySelector('h2').textContent = title;
    const body = dlg.querySelector('.nh-body');
    body.innerHTML = html;
    body.scrollTop = 0;
    body.querySelector('.apply .send')?.focus();
  }
  async function notifyHelpAct(dlg, act) {
    if (act === 'send') await sendTestNote();
    else if (act === 'yes') showHelpStep(dlg, 'works');
    else if (act === 'no') showHelpStep(dlg, 'hidden');
    else if (act === 'reload') location.reload();
    else if (act === 'allow') {
      // Allowed: the test is the welcome here.
      if (await askToNotify({ welcome: false })) await sendTestNote(); else showHelpStep(dlg, NotifyHelp.first(permission()));
    }
  }

  /**
   * The menu's test: a notification, as the inbox shows them, and the chime (even with "Play a
   * sound" off: hearing it, with no banner, says the system hid the banner). Then the dialog asks.
   */
  async function sendTestNote() {
    if (state.readonly) return;
    if (!allowed()) { openNotifyHelp(); return; }
    unlockAudio();
    try {
      await deliverNote('Test notification', {
        body: 'If you see this, the inbox\'s notifications show on this device.',
        tag: 'opspile:test',
        renotify: true,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        silent: true,
        data: { url: TEST_URL },
      });
    } catch (e) {
      openNotifyHelp('failed', { error: e.message });
      return;
    }
    // A test says what the welcome would: none on this device's next load.
    markWelcomed();
    playChime({ always: true });
    openNotifyHelp('sent', { sound: Boolean(audio) });
  }

  /** A click on the test (or the welcome): it showed. */
  function testSeen() {
    window.focus();
    const dlg = document.querySelector('dialog.notifyhelp[open]');
    if (dlg) showHelpStep(dlg, 'works');
    else if (!state.readonly) say('That was the test: notifications show on this device.');
  }

  /** This device's inbox in a tab (`tab`) or as the installed app (`app`), for the welcome. */
  const noteContext = () => (NotifyHelp.where().app ? 'app' : 'tab');
  function welcomedIn() {
    try {
      const v = JSON.parse(localStorage.getItem(WELCOMED_KEY));
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  }
  function markWelcomed() {
    const seen = welcomedIn();
    if (!seen.includes(noteContext())) localStorage.setItem(WELCOMED_KEY, JSON.stringify([...seen, noteContext()]));
  }
  /**
   * "Notifications are on", as Slack says it: `justAllowed` when the browser has just allowed them,
   * else once on this device in a tab and once as the installed app (which has the tab's
   * permission, so it never asks), and only while some notification is on. A page cannot tell
   * whether its banner showed, so a toast asks, and its button opens the troubleshooter. True if
   * it was sent.
   */
  async function welcomeNote(justAllowed = false) {
    const s = state.settings;
    if (!notifying() || !(s?.mentions || s?.threads || s?.bells?.length)) return false;
    if (!justAllowed && welcomedIn().includes(noteContext())) return false;
    markWelcomed();
    try {
      await deliverNote('Notifications are on', {
        body: 'This is how the inbox tells you of new messages while it is open.',
        tag: 'opspile:welcome',
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        silent: true,
        data: { url: TEST_URL },
      });
    } catch {
      return false;
    }
    playChime();
    say('Notifications are on. Didn\'t see the test notification?', { label: 'Fix it', run: () => openNotifyHelp('hidden') }, { stay: true });
    return true;
  }

  // ---- Thread Agent ---------------------------------------------------------------------------
  // Whether the thread agent's thinking shows under the threads (the inbox's agentItem):
  // everywhere, and in the channel on screen (`channel`: the inbox's open thread's), which wins.
  // A team's thread agents (its page in Teams) have them too, by channel. Not while viewing as
  // someone else.

  function renderTraces() {
    const box = $('tracesBox');
    box.hidden = state.readonly || !state.settings;
    if (box.hidden) return;
    const all = state.settings.traces === true;
    $('tracesAll').setAttribute('aria-checked', String(all));
    const c = cfg.channel?.() || null;
    $('tracesHere').hidden = !c?.id;
    if (c?.id) {
      const own = state.settings.channelTraces?.[c.id];
      $('tracesChannelLabel').textContent = `In ${c.label || c.id}`;
      $('tracesChannel').options[0].textContent = `Default (${all ? 'shown' : 'hidden'})`;
      $('tracesChannel').value = typeof own === 'boolean' ? (own ? 'on' : 'off') : '';
    }
    const set = Object.keys(state.settings.channelTraces || {}).length;
    // Where no thread can be open, where a channel's own is set.
    const where = cfg.channel ? '' : ' A thread open in the inbox sets its channel\'s own here.';
    $('tracesHint').textContent = `Only affects your inbox.${set
      ? ` ${set} channel${set === 1 ? ' overrides' : 's override'} this.` : ''}${where}`;
  }
  function wireTraces() {
    $('tracesAll').onclick = () => save({ traces: state.settings.traces !== true });
    $('tracesChannel').onchange = () => {
      const id = cfg.channel?.()?.id;
      if (!id) return;
      const v = $('tracesChannel').value;
      save({ channelTraces: { [id]: v === '' ? null : v === 'on' } });
    };
  }

  // ---- your tools for agents -------------------------------------------------------------------
  // Your own MCP servers and your GitHub account (src/personaladmin.js, src/agent/personal.js),
  // under Thread Agent. No agent has one on its own: a thread's agent asks you for one in its
  // sidebar (request_tool), you grant it to that thread for a day on its card, and it calls it
  // only while it answers you there, acting as you. Only you see them; not while viewing as
  // someone. Connecting GitHub or signing in to a server leaves the page and comes back to the
  // inbox (the open thread, else your view) with `#tools=`: what happened is said, and the dialog
  // opens again (TOOLS_ASKED). What cannot be taken back is asked in the dialog (askInDialog).
  const TOOLS_ASKED = Address.fragmentOf(location.href);
  // `adding`: the form to add a server is open; `draft`: what it holds while it saves.
  const myTools = {
    busy: false, data: null, note: null, adding: false, draft: null,
  };

  /** Where Connect GitHub goes: GitHub, then back to the thread open now (the inbox's). */
  const githubStart = () => {
    const thread = cfg.thread();
    return `/api/me/github/start${thread ? `?${new URLSearchParams({ thread })}` : ''}`;
  };
  /** "A", "A and B", "A, B and C". */
  const andList = (items) => (items.length < 3 ? items.join(' and ')
    : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
  /** How many threads have one of your tools now, as a few words, or ''. */
  const grantedIn = (n) => (n ? `in ${n} thread${n === 1 ? '' : 's'} now` : '');

  /** One tool's row: its name and how it stands, what it is, its actions on the right. */
  const toolRow = ({
    name, state: st, tone = '', about, errors = [], acts,
  }) => `<div class="mt-row">
    <div class="mt-what"><div class="mt-name"><b>${esc(name)}</b>${st ? `<span class="mt-state${tone ? ` ${tone}` : ''}">${esc(st)}</span>` : ''}</div>
      ${about ? `<p class="hint">${about}</p>` : ''}${errors.map((x) => `<p class="hint err">${esc(x)}</p>`).join('')}</div>
    <div class="mt-acts">${acts}</div></div>`;

  function myToolsGithub(g) {
    if (!g) return '';
    if (!g.available) return toolRow({ name: 'GitHub', state: 'not set up', about: esc(g.problem || 'Not set up in this inbox.'), acts: '' });
    // Adobe's own organizations by name, the other accounts only counted (src/agent/githubuser.js).
    const names = (g.accounts || []).map((a) => `<span class="mt-acct">${esc(a)}</span>`);
    if (g.others) names.push(`${g.others} other account${g.others === 1 ? '' : 's'}`);
    const where = names.length ? ` in ${andList(names)}` : '';
    const about = `Issues, comments and pull requests as you${where}, as far as your own access goes.`;
    if (!g.connected) {
      return toolRow({
        name: 'GitHub', state: 'not connected', about, errors: [g.error].filter(Boolean), acts: `<a class="btn primary" href="${esc(githubStart())}">Connect GitHub</a>`,
      });
    }
    return toolRow({
      name: 'GitHub',
      state: [`connected as ${g.login}`, grantedIn(g.granted)].filter(Boolean).join(', '),
      tone: 'ok',
      about,
      errors: [g.error].filter(Boolean),
      acts: `<a class="btn" href="${esc(githubStart())}">Reconnect</a><button type="button" data-mt="gh-off">Disconnect</button>`,
    });
  }

  function myToolsServer(s) {
    const signedOut = s.auth === 'oauth' && !s.oauth?.connected;
    let [st, tone] = ['not checked', ''];
    if (!s.enabled) st = 'off';
    else if (signedOut) [st, tone] = ['not signed in', 'warn'];
    else if (s.checkError) [st, tone] = ['unreachable', 'warn'];
    else if (s.checkedAt) [st, tone] = [`${s.tools.length} tool${s.tools.length === 1 ? '' : 's'}`, 'ok'];
    const sign = s.auth === 'oauth' && s.enabled
      ? `<button type="button" data-mt="sign" data-id="${esc(s.id)}"${signedOut ? ' class="primary"' : ''}>${signedOut ? 'Sign in' : 'Sign in again'}</button>${signedOut ? '' : `<button type="button" data-mt="signout" data-id="${esc(s.id)}">Sign out</button>`}` : '';
    const about = `<span class="mono">${esc(s.url)}</span>${s.description ? ` · ${esc(s.description)}` : ''}`;
    return toolRow({
      name: s.name,
      state: [st, grantedIn(s.granted)].filter(Boolean).join(', '),
      tone,
      about,
      errors: [s.enabled && s.checkError, s.oauth?.error].filter(Boolean),
      acts: `${sign}${s.enabled && !signedOut ? `<button type="button" data-mt="check" data-id="${esc(s.id)}">Check</button>` : ''}
        <button type="button" data-mt="toggle" data-id="${esc(s.id)}">${s.enabled ? 'Switch off' : 'Switch on'}</button>
        <button type="button" data-mt="remove" data-id="${esc(s.id)}">Remove</button>`,
    });
  }

  /** The form that adds a server: OAuth first, where this inbox can keep a sign-in. */
  function myToolsForm(d) {
    const f = myTools.draft || {};
    const auth = f.auth || (d.oauth ? 'oauth' : 'headers');
    const off = myTools.busy ? ' disabled' : '';
    const hdr = auth === 'oauth' ? ' hidden' : '';
    return `<form class="mt-add" autocomplete="off">
      <label>Name<input name="name" required pattern="[a-z][a-z0-9_\\-]{0,31}" value="${esc(f.name || '')}"></label>
      <p class="hint">Lowercase letters, digits, - and _, such as tickets.</p>
      <label>URL<input name="url" type="url" required class="mono" value="${esc(f.url || '')}"></label>
      <p class="hint">The server's Streamable HTTP endpoint, often ending in /mcp.</p>
      <label>What it is for<input name="description" maxlength="500" value="${esc(f.description || '')}"></label>
      <label>Sign-in<select name="auth">${d.oauth ? `<option value="oauth"${auth === 'oauth' ? ' selected' : ''}>OAuth: you sign in at the server</option>` : ''}
        <option value="headers"${auth === 'headers' ? ' selected' : ''}>A request header: an API key or a token</option></select></label>
      <label class="mt-hdr"${hdr}>Header<input name="header" value="${esc(f.header || 'Authorization')}"></label>
      <label class="mt-hdr"${hdr}>Value<input name="value" type="password"></label>
      <p class="hint mt-hdr"${hdr}>Usually Bearer and the token. Kept encrypted, never shown again.</p>
      <div class="mt-acts mt-submit"><button type="button" data-mt="cancel"${off}>Cancel</button><button class="primary"${off}>${auth === 'oauth' ? 'Add and sign in' : 'Add'}</button></div></form>`;
  }

  function renderMyTools(dlg) {
    const body = dlg.querySelector('.mt-body');
    const d = myTools.data;
    const note = myTools.note ? `<p class="mt-note${myTools.note.err ? ' err' : ''}" role="status">${esc(myTools.note.text)}</p>` : '';
    if (!d) { body.innerHTML = `${note}<p class="hint">Loading…</p>`; return; }
    body.innerHTML = `${note}
      <p class="hint">An agent gets one of these only when it asks you in a thread's sidebar and you grant it, for that thread and a day. It then acts as you, only while it answers you. Only you see them.</p>
      <section>${myToolsGithub(d.github)}</section>
      <section><div class="mt-head"><h3>Your MCP servers</h3>${myTools.adding ? '' : '<button type="button" data-mt="add">Add a server</button>'}</div>
        ${d.servers.map(myToolsServer).join('')}${!d.servers.length && !myTools.adding ? '<p class="hint">None yet.</p>' : ''}
        ${myTools.adding ? myToolsForm(d) : ''}</section>`;
    const form = body.querySelector('.mt-add');
    if (!form) return;
    form.elements.auth.onchange = () => {
      const oauth = form.elements.auth.value === 'oauth';
      form.querySelectorAll('.mt-hdr').forEach((l) => { l.hidden = oauth; });
      form.querySelector('button.primary').textContent = oauth ? 'Add and sign in' : 'Add';
    };
    if (!myTools.draft) form.elements.name.focus();
  }

  /**
   * What cannot be taken back, asked in the dialog in place of what it shows (no dialog over the
   * dialog): true for `yes`; false for Cancel, or once the dialog closes, when `back` shows them
   * again. `what` is the HTML of what it is about, where the question does not name it.
   */
  function askInDialog(dlg, question, detail, yes, { what = '', back = renderMyTools } = {}) {
    return new Promise((resolve) => {
      const body = dlg.querySelector('.mt-body');
      body.innerHTML = `<div class="mt-ask" role="group" aria-label="${esc(question)}"><p><b>${esc(question)}</b></p>${what}<p class="hint">${esc(detail)}</p>
        <div class="mt-acts mt-submit"><button type="button" data-ask="no">Cancel</button><button type="button" class="danger" data-ask="yes">${esc(yes)}</button></div></div>`;
      const done = (answer) => {
        body.removeEventListener('click', click);
        dlg.removeEventListener('close', closed);
        if (!answer && dlg.open) back(dlg);
        resolve(answer);
      };
      const click = (e) => { const b = e.target.closest('[data-ask]'); if (b) done(b.dataset.ask === 'yes'); };
      const closed = () => done(false);
      body.addEventListener('click', click);
      dlg.addEventListener('close', closed);
      body.querySelector('[data-ask="no"]').focus();
    });
  }

  async function loadMyTools(dlg, clear = true) {
    if (clear) myTools.data = null;
    renderMyTools(dlg);
    const res = await request('GET', '/api/me/mcp').catch(() => null);
    if (!dlg.isConnected) return;
    if (res?.ok) myTools.data = res.data;
    else myTools.note = { text: res?.data?.error || 'Could not load your tools.', err: true };
    renderMyTools(dlg);
  }

  async function myToolsCall(dlg, method, path, body, done) {
    if (myTools.busy) return null;
    myTools.busy = true;
    renderMyTools(dlg);
    const res = await request(method, path, body).catch((e) => ({ ok: false, data: { error: e.message } }));
    myTools.busy = false;
    if (!res.ok || res.data?.error) myTools.note = { text: res.data?.error || `The inbox answered ${res.status}`, err: true };
    else if (done) myTools.note = { text: done };
    if (res.ok) await loadMyTools(dlg, false);
    else renderMyTools(dlg);
    return res;
  }

  async function myToolsClick(dlg, e) {
    const el = e.target.closest('[data-mt]');
    if (!el || el.disabled) return;
    const act = el.dataset.mt;
    if (act === 'close') { dlg.close(); return; }
    if (act === 'add' || act === 'cancel') {
      myTools.adding = act === 'add';
      myTools.draft = null;
      myTools.note = null;
      renderMyTools(dlg);
      return;
    }
    const s = myTools.data?.servers.find((x) => String(x.id) === el.dataset.id);
    if (act === 'gh-off') {
      if (!await askInDialog(dlg, 'Disconnect your GitHub account?', 'Agents lose it in every thread you granted it to, and GitHub forgets that you authorized the app.', 'Disconnect')) return;
      await myToolsCall(dlg, 'POST', '/api/me/github/disconnect', {}, 'GitHub is disconnected.');
    } else if (act === 'toggle' && s) {
      await myToolsCall(dlg, 'PUT', '/api/me/mcp', { id: s.id, enabled: !s.enabled }, `${s.name} is ${s.enabled ? 'off' : 'on'}.`);
    } else if (act === 'check' && s) {
      await myToolsCall(dlg, 'POST', '/api/me/mcp/check', { id: s.id }, `Checked ${s.name}.`);
    } else if (act === 'sign' && s) {
      const res = await myToolsCall(dlg, 'POST', '/api/me/mcp/oauth/start', { id: s.id, thread: cfg.thread() || null });
      if (res?.ok && res.data.authorizationUrl) location.href = res.data.authorizationUrl;
    } else if (act === 'signout' && s) {
      await myToolsCall(dlg, 'POST', '/api/me/mcp/oauth/disconnect', { id: s.id }, `Signed out of ${s.name}.`);
    } else if (act === 'remove' && s) {
      if (!await askInDialog(dlg, `Remove ${s.name}?`, 'Agents lose it in every thread you granted it to.', 'Remove')) return;
      await myToolsCall(dlg, 'DELETE', '/api/me/mcp', { id: s.id }, `${s.name} is removed.`);
    }
  }

  async function myToolsSubmit(dlg, e) {
    const form = e.target.closest('.mt-add');
    if (!form) return;
    e.preventDefault();
    const f = form.elements;
    const body = {
      name: f.name.value.trim(), url: f.url.value.trim(), description: f.description.value.trim(), auth: f.auth.value,
    };
    if (body.auth !== 'oauth' && f.value.value.trim()) body.headers = [{ name: f.header.value.trim(), value: f.value.value }];
    // What was typed stays while it saves, and when it is refused.
    myTools.draft = { ...body, header: f.header.value };
    const res = await myToolsCall(dlg, 'POST', '/api/me/mcp', body, `Added ${body.name}.`);
    const added = res?.ok && !res.data?.error && res.data.server;
    if (!added) return;
    myTools.adding = false;
    myTools.draft = null;
    if (added.auth !== 'oauth') { renderMyTools(dlg); return; }
    // Signed in at once: agents can use it only then.
    const go = await myToolsCall(dlg, 'POST', '/api/me/mcp/oauth/start', { id: added.id, thread: cfg.thread() || null });
    if (go?.ok && go.data.authorizationUrl) location.href = go.data.authorizationUrl;
  }

  /** Opens your tools; `note` is what to say first (`{ text, err }`). */
  function openMyTools(note = null) {
    if (state.readonly) return;
    $('menu')?.hidePopover?.();
    myTools.note = note;
    myTools.adding = false;
    myTools.draft = null;
    let dlg = document.querySelector('dialog.mytools:not(.connected)[open]');
    if (!dlg) {
      dlg = toNode(`<dialog class="mytools" aria-labelledby="mytools-title">
        <div class="top"><h2 id="mytools-title">Your tools for agents</h2><button type="button" class="close" data-mt="close" aria-label="Close" title="Close (Esc)"><span class="s2-cross" aria-hidden="true"></span></button></div>
        <div class="mt-body"></div></dialog>`);
      dlg.addEventListener('click', (e) => myToolsClick(dlg, e));
      dlg.addEventListener('submit', (e) => myToolsSubmit(dlg, e));
      dlg.addEventListener('close', () => Dialog.remove(dlg));
      document.body.append(dlg);
      dlg.showModal();
    }
    loadMyTools(dlg);
  }

  /** What the address said, back from GitHub or a server's sign-in (`#tools=`): said, and shown. */
  function myToolsAsked() {
    const what = TOOLS_ASKED.get('tools');
    if (!what || state.readonly) return;
    if (what === 'github') openMyTools({ text: `GitHub is connected as ${TOOLS_ASKED.get('login') || 'you'}. Grant it on the agent's card when it asks.` });
    else if (what === 'connected') openMyTools({ text: `Signed in to ${TOOLS_ASKED.get('server') || 'your server'}.` });
    else if (what === 'error') openMyTools({ text: TOOLS_ASKED.get('error') || 'That did not work.', err: true });
  }

  // ---- your connected agents -------------------------------------------------------------------
  // The other way round: the agents outside the inbox (MCP clients of its /mcp) that you let act as
  // you, on the consent page or with a code (src/oauth.js, src/connectedagents.js). Only yours, not
  // while viewing as someone. `#connected-agents` opens them: the page that says a code was
  // approved links there. A client names itself, so its name is shown as what it calls itself,
  // apart from what the inbox knows: how you connected it, since when and when it was last active.
  const connected = { busy: false, data: null, note: null };

  const whenAt = (at) => `<time datetime="${esc(at)}">${esc(new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }))}</time>`;
  const isLocal = (host) => /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(host);

  /** How you connected an agent, as HTML. */
  function connectedHow(a) {
    if (a.via === 'redirect') {
      return isLocal(a.host) ? `Its key went to a program on your own computer (<b>${esc(a.host)}</b>).`
        : `Its key went to <b>${esc(a.host)}</b>.`;
    }
    if (a.via === 'device') {
      return a.place ? `You typed the code of a machine, started from <b>${esc(a.place)}</b> (roughly).`
        : 'You typed the code of a machine. Where it was started is not known.';
    }
    const hosts = (a.hosts || []).map((h) => `<b>${esc(h)}</b>`);
    return `You connected it before the inbox kept how.${hosts.length ? ` It registered to have its key sent to ${andList(hosts)}.` : ''}`;
  }
  /** An agent: what it calls itself, how it stands, how and since when it is connected. */
  function connectedWhat(a) {
    const [st, tone] = {
      active: ['active in the last hour', ' ok'],
      waiting: ['approved, has not fetched its key yet', ' warn'],
    }[a.state] || [`not active since ${whenAt(a.quietSince)}`, ''];
    return `<div class="mt-what"><div class="mt-name"><b>Calls itself <q><bdi>${esc(a.name)}</bdi></q></b><span class="mt-state${tone}">${st}</span></div>
      <p class="hint">${connectedHow(a)} ${a.state === 'waiting' ? 'Approved' : 'Connected since'} ${whenAt(a.since)}${a.via ? '' : ' or earlier'}.</p></div>`;
  }

  function renderConnected(dlg) {
    const body = dlg.querySelector('.mt-body');
    const list = connected.data;
    const note = connected.note ? `<p class="mt-note${connected.note.err ? ' err' : ''}" role="status">${esc(connected.note.text)}</p>` : '';
    if (!list) { body.innerHTML = connected.note?.err ? note : `${note}<p class="hint">Loading…</p>`; return; }
    body.innerHTML = `${note}
      <p class="hint">Programs outside the inbox that you let act as you: they read the inbox of your teams, and reply, react and resolve as you. Only you see them here. What the inbox's own agents may use for you is under Your tools for agents.</p>
      ${list.length ? `<p class="hint">Each program chose its name itself, and nobody checked it.</p>
      <section>${list.map((a) => `<div class="mt-row">${connectedWhat(a)}
        <div class="mt-acts"><button type="button" data-ca="end" data-id="${esc(a.id)}" aria-label="${esc(`Disconnect ${a.name}`)}"${connected.busy ? ' disabled' : ''}>Disconnect</button></div></div>`).join('')}</section>`
    : '<section><p>No agent is connected.</p></section>'}`;
  }

  async function loadConnected(dlg) {
    const res = await request('GET', '/api/me/connected-agents').catch(() => null);
    if (!dlg.isConnected) return;
    connected.data = res?.ok ? res.data.agents : null;
    // What was said stays: that one is disconnected holds, also when the rest does not load.
    if (!res?.ok) connected.note = { text: [connected.note?.text, res?.data?.error || 'Could not load your connected agents.'].filter(Boolean).join(' '), err: true };
    renderConnected(dlg);
  }

  async function connectedClick(dlg, e) {
    const el = e.target.closest('[data-ca]');
    if (!el || el.disabled) return;
    if (el.dataset.ca === 'close') { dlg.close(); return; }
    const a = connected.data?.find((x) => x.id === el.dataset.id);
    if (!a || connected.busy) return;
    const several = a.via ? '' : ' If you connected it more than once back then, all of those end.';
    const detail = `It loses its access at once. To act as you again, it has to ask, and you have to approve it.${several}`;
    if (!await askInDialog(dlg, 'Disconnect this agent?', detail, 'Disconnect', { what: connectedWhat(a), back: renderConnected })) return;
    connected.busy = true;
    connected.note = null;
    renderConnected(dlg);
    const res = await request('DELETE', '/api/me/connected-agents', { id: a.id }).catch(() => null);
    connected.busy = false;
    if (res?.ok) connected.note = { text: `Disconnected “${a.name}”.` };
    else if (res?.status === 404) connected.note = { text: `“${a.name}” was not connected any more.` };
    // Refused, or no answer: said as what it may be, and the list loaded again says what it is.
    else connected.note = { text: `Could not disconnect “${a.name}”: it may still have its access. ${res?.data?.error || 'The inbox did not answer.'}`, err: true };
    await loadConnected(dlg);
  }

  /** Opens your connected agents. */
  function openConnected() {
    if (state.readonly) return;
    $('menu')?.hidePopover?.();
    Object.assign(connected, { data: null, note: null });
    let dlg = document.querySelector('dialog.connected[open]');
    if (!dlg) {
      dlg = toNode(`<dialog class="mytools connected" aria-labelledby="connected-title">
        <div class="top"><h2 id="connected-title">Your connected agents</h2><button type="button" class="close" data-ca="close" aria-label="Close" title="Close (Esc)"><span class="s2-cross" aria-hidden="true"></span></button></div>
        <div class="mt-body"></div></dialog>`);
      dlg.addEventListener('click', (e) => connectedClick(dlg, e));
      dlg.addEventListener('close', () => Dialog.remove(dlg));
      document.body.append(dlg);
      dlg.showModal();
    }
    renderConnected(dlg);
    loadConnected(dlg);
  }

  // ---- Translation -----------------------------------------------------------------------------

  /** The translation section: the switch, and the languages you read as written. */
  function renderTranslate() {
    const box = $('translateBox');
    box.hidden = state.readonly || !state.settings;
    if (box.hidden) return;
    const s = state.settings;
    $('translateOn').setAttribute('aria-checked', String(s.translate !== false));
    $('translateLabel').textContent = `Translate threads into ${languageName(readerLanguage())}`;
    $('translateList').innerHTML = (s.noTranslate || []).map((l) => `<div class="bell"><span>${esc(`As written: ${languageName(l)}`)}</span><button type="button" data-retranslate="${esc(l)}" title="Translate threads in ${esc(languageName(l))} again" aria-label="Translate threads in ${esc(languageName(l))} again">✕</button></div>`).join('');
    $('translateHint').textContent = s.translate === false ? 'Every thread shows as it was written.'
      : 'Threads in other languages are machine-translated, and a draft shows its translation under it.';
  }
  function wireTranslate() {
    $('translateOn').onclick = () => save({ translate: state.settings.translate === false });
    $('translateList').onclick = (e) => {
      const x = e.target.closest('[data-retranslate]');
      if (x) save({ noTranslate: (state.settings.noTranslate || []).filter((l) => l !== x.dataset.retranslate) });
    };
  }

  // ---- Keyboard, the tour ---------------------------------------------------------------------

  /** A row's keys: each key a <kbd>, keys pressed together one, `click` the pointer's. */
  const keysHtml = (keys) => keys.split(' ').map((k) => (k === 'click' ? 'click' : `<kbd>${esc(keyLabel(k))}</kbd>`)).join(' ');
  /** The page's own keys, and every shortcut: the inbox's sheet there, a link to it elsewhere. */
  function renderKeys() {
    const list = $('keys');
    list.innerHTML = (cfg.keys || []).map(([what, keys, title]) => `<dt${title ? ` title="${esc(title)}"` : ''}>${esc(what)}</dt><dd>${keysHtml(keys)}</dd>`).join('');
    list.hidden = !cfg.keys?.length;
    const all = $('keysAll');
    if (cfg.shortcuts) {
      all.innerHTML = `All keyboard shortcuts<kbd class="end">${esc(keyLabel('⌘/'))}</kbd>`;
      all.setAttribute('aria-keyshortcuts', 'Meta+/ Control+/');
    } else {
      all.textContent = 'The inbox\'s keyboard shortcuts';
      all.removeAttribute('aria-keyshortcuts');
    }
  }
  function wireKeys() {
    $('keysAll').onclick = () => {
      $('menu')?.hidePopover?.();
      if (cfg.shortcuts) cfg.shortcuts();
      else location.assign(Address.inboxHref({ hash: { keys: '' } }));
    };
    // The inbox's tour, there; from any other page, the inbox with it.
    $('tourAgain').onclick = () => {
      $('menu')?.hidePopover?.();
      if (cfg.tour) cfg.tour();
      else location.assign(Address.inboxHref({ hash: { tour: '' } }));
    };
  }

  // ---- the menu --------------------------------------------------------------------------------

  /** Every section as it is now: the menu opening draws them again (the open thread's channel). */
  function render() {
    if (!state.me) return;
    renderAs();
    renderExpert();
    renderNotify();
    renderTraces();
    $('agentsBox').hidden = state.readonly;
    renderTranslate();
    renderKeys();
    globalThis.Follow?.menu?.();
  }

  /**
   * Starts the menu for `me` (GET /api/me's answer), with what the page adds (see above); again,
   * with more of it. Following comes from ui/follow.js, started here where the page did not.
   */
  function init(me, opts = {}) {
    state.me = me;
    const { settings, readonly, ...rest } = opts;
    Object.assign(cfg, Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)));
    if (!state.settings) state.settings = settings || me.settings || DEFAULTS();
    if (readonly !== undefined) state.readonly = Boolean(readonly);
    else if (me.readonly) state.readonly = true;
    if (globalThis.Follow && !Follow.state()) {
      Follow.init({ me, readonly: Boolean(me.readonly) });
      Follow.set(me.follows || null);
    }
    if (!wired && $('menu')) {
      wired = true;
      wireAs();
      wireExpert();
      wireNotify();
      wireTraces();
      wireTranslate();
      wireKeys();
      $('myTools').onclick = () => openMyTools();
      $('connectedAgents').onclick = () => openConnected();
      $('menu').addEventListener('beforetoggle', (e) => {
        if (e.newState !== 'open') return;
        render();
        loadPeople();
      });
      render();
      myToolsAsked();
      if (TOOLS_ASKED.has('connected-agents')) openConnected();
      return;
    }
    render();
  }

  /** Viewing as person `id` (the admin team, in the inbox), or as yourself again (null). */
  function viewing(id) {
    state.as = id || null;
    state.readonly = Boolean(id);
    render();
  }

  // The sections, drawn as the page loads: ui/header.js puts Appearance before the keyboard's.
  const menu = typeof document === 'undefined' ? null : $('menu');
  if (menu && !menu.children.length) menu.innerHTML = MARKUP;

  return {
    init,
    render,
    save,
    viewing,
    settings: () => state.settings,
    defaults: DEFAULTS,
    openTools: openMyTools,
    openConnected,
    // Notifications, which the inbox shows, and its troubleshooter.
    canNotify,
    allowed,
    askToNotify,
    deliverNote,
    openNotifyHelp,
    sendTestNote,
    testSeen,
    welcomeNote,
    unlockAudio,
    playChime,
    soundOn,
    TEST_URL,
    BELL,
    PERSONAL_VIEW,
    MARKUP,
    // The keyboard's names, and the languages'.
    MAC,
    keyLabel,
    readerLanguage,
    languageName,
  };
})();
