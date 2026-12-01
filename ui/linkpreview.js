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

/** A hover/focus preview shared by links marked data-link-preview, including redrawn rows. */
(() => {
  const cache = new Map();
  let card;
  let current;
  let timer;
  let closing;

  function close() {
    clearTimeout(timer);
    clearTimeout(closing);
    current?.removeAttribute('aria-describedby');
    current = null;
    if (card?.matches(':popover-open')) card.hidePopover();
  }

  function leave() {
    clearTimeout(timer);
    closing = setTimeout(() => {
      if (!card?.matches(':hover') && !current?.matches(':hover, :focus')) close();
    }, 150);
  }

  async function metadata(href) {
    if (!cache.has(href)) {
      const pending = (async () => {
        const res = await fetch(`/api/topics/trends/preview?url=${encodeURIComponent(href)}`, {
          credentials: 'same-origin', redirect: 'manual',
        });
        if (res.type === 'opaqueredirect' || res.status === 0) throw new Error('Sign in again to load a preview.');
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || 'Preview unavailable.');
        return body;
      })();
      if (cache.size >= 128) cache.delete(cache.keys().next().value);
      cache.set(href, pending);
    }
    try {
      return await cache.get(href);
    } catch (e) {
      cache.delete(href);
      throw e;
    }
  }

  function place() {
    const box = current.getBoundingClientRect();
    const gap = parseFloat(getComputedStyle(card).getPropertyValue('padding'));
    card.style.left = `${Math.max(gap, Math.min(box.left, innerWidth - card.offsetWidth - gap))}px`;
    const below = box.bottom + gap;
    card.style.top = `${Math.max(gap, below + card.offsetHeight <= innerHeight
      ? below : box.top - card.offsetHeight - gap)}px`;
  }

  function text(tag, value) {
    const el = document.createElement(tag);
    el.textContent = value;
    card.append(el);
  }

  async function show(link) {
    close();
    current = link;
    if (!card) {
      card = document.createElement('div');
      card.id = 'linkPreview';
      card.className = 'link-preview';
      card.popover = 'manual';
      card.setAttribute('role', 'tooltip');
      card.setAttribute('aria-live', 'polite');
      card.addEventListener('pointerenter', () => clearTimeout(closing));
      card.addEventListener('pointerleave', leave);
      document.body.append(card);
    }
    link.setAttribute('aria-describedby', card.id);
    card.replaceChildren();
    text('strong', link.textContent);
    text('p', 'Loading preview…');
    card.showPopover();
    place();
    try {
      const data = await metadata(link.href);
      if (current !== link) return;
      if (!link.isConnected) { close(); return; }
      card.replaceChildren();
      text('small', data.site);
      text('strong', data.title || link.textContent);
      if (data.description) text('p', data.description);
      text('small', data.url);
      if (data.image) {
        const img = document.createElement('img');
        img.alt = '';
        img.referrerPolicy = 'no-referrer';
        img.onload = () => { if (current === link) place(); };
        img.onerror = () => { img.remove(); if (current === link) place(); };
        img.src = data.image;
        card.prepend(img);
      }
    } catch (e) {
      if (current !== link) return;
      if (!link.isConnected) { close(); return; }
      card.replaceChildren();
      text('strong', link.textContent);
      text('p', e.message);
      text('small', link.href);
    }
    if (current === link) place();
  }

  const linkOf = (event) => event.target.closest('a[data-link-preview]');
  document.addEventListener('pointerover', (e) => {
    const link = linkOf(e);
    if (!link || link.contains(e.relatedTarget)) return;
    clearTimeout(closing);
    clearTimeout(timer);
    if (current !== link) timer = setTimeout(() => show(link), 350);
  });
  document.addEventListener('pointerout', (e) => {
    if (linkOf(e)) leave();
  });
  document.addEventListener('focusin', (e) => {
    const link = linkOf(e);
    if (link) show(link);
    else close();
  });
  document.addEventListener('focusout', (e) => { if (linkOf(e)) leave(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  document.addEventListener('pointerdown', close);
  document.addEventListener('scroll', (e) => {
    if (!current || card?.contains(e.target)) return;
    if (current.matches(':focus')) place();
    else close();
  }, true);
  window.addEventListener('resize', close);
})();
