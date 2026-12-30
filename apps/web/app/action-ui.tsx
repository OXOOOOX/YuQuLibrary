'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from './artwork';

// Bind the decision to its caller's lifetime. In particular, an account change
// cannot carry an unanswered destructive action into the new session.
export function useDecision() {
  const [message, setMessage] = useState('');
  const label = useId();
  const box = useRef<HTMLDialogElement>(null);
  const resolve = useRef<((result: boolean) => void) | null>(null);
  function finish(result: boolean) {
    const done = resolve.current;
    resolve.current = null;
    box.current?.close();
    setMessage('');
    done?.(result);
  }
  useEffect(() => {
    if (!message) return;
    const dialog = box.current!;
    dialog.showModal();
    dialog.querySelector('button')?.focus();
    return () => {
      dialog.close();
      resolve.current?.(false);
      resolve.current = null;
    };
  }, [message]);
  function decide(question: string) {
    if (resolve.current) return Promise.resolve(false);
    return new Promise<boolean>(done => { resolve.current = done; setMessage(question); });
  }
  const decision = message && <dialog className="decision" ref={box} aria-labelledby={label}
    onKeyDown={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); finish(false); }}>
    <p id={label}>{message}</p>
    <div><button type="button" data-action="" aria-label="取消" onClick={() => finish(false)}><Icon name="close" /></button>
      <button type="button" data-action="" className="danger" aria-label="确认上述操作" onClick={() => finish(true)}><Icon name="confirm" /></button></div>
  </dialog>;
  return { decide, decision };
}

// One delegated observer covers menus, dynamically loaded lists and dialogs.
// The hint is mounted in the current top layer, outside React's text nodes.
export function ActionHints() {
  useEffect(() => {
    const scope = new AbortController();
    const options = { capture: true, signal: scope.signal };
    const find = (event: Event) => event.target instanceof Element
      ? event.target.closest<HTMLElement>('[data-action], .book-cover') : null;
    const hint = document.createElement('div');
    hint.className = 'action-hint';
    hint.setAttribute('aria-hidden', 'true');
    let timer = 0, fade = 0, frame = 0;
    let held: HTMLElement | null = null;
    let focused: HTMLElement | null = null;
    let keyboard = true;
    function hide() {
      clearTimeout(timer); clearTimeout(fade); cancelAnimationFrame(frame);
      frame = 0; focused = null; hint.remove();
    }
    function position(button: HTMLElement) {
      const rect = button.getBoundingClientRect();
      hint.hidden = !rect.width || !rect.height || rect.bottom <= 0 || rect.top >= innerHeight;
      if (hint.hidden) return;
      hint.style.left = Math.max(6, Math.min(innerWidth - hint.offsetWidth - 6, rect.left + (rect.width - hint.offsetWidth) / 2)) + 'px';
      hint.style.top = (rect.top > hint.offsetHeight + 12 ? rect.top - hint.offsetHeight - 6 : rect.bottom + 6) + 'px';
    }
    function show(button: HTMLElement, fromFocus = false) {
      hide();
      if (!button.getClientRects().length) return;
      const action = button.getAttribute('aria-label') || button.title;
      if (!action) return;
      const state = button.getAttribute('aria-checked');
      const detail = button.matches(':disabled') && button.title && button.title !== action ? ' · ' + button.title : '';
      hint.textContent = action + (state === null ? '' : state === 'true' ? ' · 已开启' : ' · 已关闭') + detail;
      focused = fromFocus ? button : null;
      (button.closest('dialog') || document.body).append(hint);
      position(button);
    }
    // Tab can scroll several ancestors after focusin. Only the current
    // keyboard hint may follow that movement. Never revive a dismissed hint.
    function reposition() {
      if (!focused) { hide(); return; }
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        if (focused && focused.contains(document.activeElement)) position(focused);
        else hide();
      });
    }
    // Layout changes under a stationary pointer also fire pointerover. Wait
    // for real movement so a newly exposed control cannot mask the result.
    document.addEventListener('pointermove', event => {
      const button = find(event);
      if (event.pointerType !== 'mouse' || event.buttons) return;
      if (focused) {
        if (!event.movementX && !event.movementY) return;
        keyboard = false;
        hide();
      }
      if (button) {
        clearTimeout(timer);
        if (!hint.isConnected) timer = window.setTimeout(() => show(button), 320);
      }
    }, options);
    document.addEventListener('pointerout', event => { if (!focused && event.pointerType === 'mouse') hide(); }, options);
    document.addEventListener('focusin', event => {
      const button = find(event);
      if (keyboard && button?.matches(':focus-visible')) show(button, true);
    }, options);
    document.addEventListener('focusout', hide, options);
    document.addEventListener('keydown', event => {
      if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
      keyboard = event.key !== 'Escape';
      held = null;
      if (!focused || ['Escape', 'Tab', 'Enter', ' '].includes(event.key)) hide();
    }, options);
    document.addEventListener('scroll', reposition, options);
    window.addEventListener('resize', reposition, options);
    window.addEventListener('blur', hide, options);
    document.addEventListener('pointerdown', event => {
      keyboard = false; hide(); held = null;
      const button = find(event);
      if (!button || event.pointerType === 'mouse' || !event.isPrimary) return;
      timer = window.setTimeout(() => { held = button; show(button); }, 480);
    }, options);
    document.addEventListener('pointerup', () => {
      clearTimeout(timer);
      if (held) fade = window.setTimeout(hide, 1600);
    }, options);
    document.addEventListener('pointercancel', hide, options);
    document.addEventListener('contextmenu', event => { if (find(event) && held) event.preventDefault(); }, options);
    document.addEventListener('click', event => {
      if (held && event.detail) {
        event.preventDefault(); event.stopImmediatePropagation(); held = null;
      } else hide();
    }, options);
    return () => { scope.abort(); hide(); };
  }, []);
  return null;
}
