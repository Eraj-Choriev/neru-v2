// ============================================
// NŪR — Toasts
// ============================================
//
// A port of Sonner 2.0.8 (github.com/emilkowalski/sonner, MIT © Emil Kowalski)
// from React to plain DOM: the same stack, timings, swipe thresholds and
// expand-on-hover. Styles are in css/components.css. Call it through
// ui.showToast() / ui.showLoading().
//
// A toast with an `id` replaces the previous one with that id in place, so a
// process ("building the route" → "route ready") is one toast that changes
// rather than a pile of them.

const TOAST = {
  VISIBLE: 3,
  LIFETIME: 4000,
  GAP: 14,
  UNMOUNT_MS: 200,
  SWIPE_PX: 45,
  SWIPE_VELOCITY: 0.11, // px per ms
};

const TOAST_ICONS = {
  success: '<circle cx="12" cy="12" r="9"/><path d="m8 12 2.7 2.7L16 9.3"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  warning: '<path d="M10.3 4.3 2.7 17.5A2 2 0 0 0 4.4 20.5h15.2a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0Z"/><path d="M12 9.5v4M12 17h.01"/>',
  error: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5h.01"/>',
};

class Toaster {
  constructor() {
    this.toasts = []; // newest first
    this.list = null;
    this.expanded = false;
    this._seq = 0;
  }

  /** duration: Infinity keeps the toast until dismiss(id). */
  show(message, { type = 'info', duration = TOAST.LIFETIME, id = null, description = '', action = null } = {}) {
    this._mount();
    const key = String(id ?? `${type}:${message}`); // the same words twice are one toast
    let toast = this.toasts.find((t) => t.id === key);
    if (!toast) {
      toast = { id: key, el: this._element() };
      this.toasts.unshift(toast);
      this.list.prepend(toast.el);
      this._bindSwipe(toast);
    }
    this._fill(toast, { message, type, description, action });
    toast.remaining = duration;
    toast.el.style.height = 'auto';
    toast.height = toast.el.getBoundingClientRect().height;
    toast.el.style.height = '';
    this._layout();
    if (!toast.el.dataset.mounted) {
      void toast.el.offsetHeight; // commit the entering pose
      toast.el.dataset.mounted = 'true';
    }
    this._resume(toast);
    return key;
  }

  dismiss(id) {
    const toast = this.toasts.find((t) => t.id === String(id));
    if (!toast) return;
    this._pause(toast);
    this.toasts = this.toasts.filter((t) => t !== toast);
    toast.el.dataset.removed = 'true';
    setTimeout(() => toast.el.remove(), TOAST.UNMOUNT_MS);
    if (!this.toasts.length) this.expanded = false;
    this._layout();
  }

  _mount() {
    if (this.list) return;
    const region = document.createElement('section');
    region.setAttribute('aria-live', 'polite');
    region.setAttribute('aria-relevant', 'additions text');
    region.setAttribute('aria-atomic', 'false');
    this.list = document.createElement('ol');
    this.list.className = 'toaster';
    region.append(this.list);
    document.body.append(region);

    // Phones get their messages under the header: the bottom edge there
    // belongs to the tab bar, the station card, the route and the meter.
    const phone = window.matchMedia(PHONE_QUERY);
    const place = () => { this.list.dataset.side = phone.matches ? 'top' : 'bottom'; };
    phone.addEventListener('change', place);
    place();

    const hold = (on) => {
      this.expanded = on && this.toasts.length > 1;
      this.toasts.forEach((t) => (on ? this._pause(t) : this._resume(t)));
      this._layout();
    };
    this.list.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') hold(true); });
    this.list.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hold(false); });
    document.addEventListener('visibilitychange', () => {
      this.toasts.forEach((t) => (document.hidden ? this._pause(t) : this._resume(t)));
    });
  }

  _element() {
    const el = document.createElement('li');
    el.className = 'toast';
    el.innerHTML = `<span class="toast-icon" aria-hidden="true"></span>
      <span class="toast-copy"><span class="toast-title"></span><span class="toast-desc"></span></span>`;
    return el;
  }

  _fill({ id, el }, { message, type, description, action }) {
    el.dataset.type = type;
    type === 'error' ? el.setAttribute('role', 'alert') : el.removeAttribute('role');
    el.querySelector('.toast-icon').innerHTML = type === 'loading'
      ? '<span class="toast-spinner"></span>'
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${TOAST_ICONS[type] || TOAST_ICONS.info}</svg>`;
    el.querySelector('.toast-title').textContent = message;
    el.querySelector('.toast-desc').textContent = description;
    el.querySelector('.toast-action')?.remove();
    if (action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'toast-action';
      button.textContent = action.label;
      button.onclick = () => { this.dismiss(id); action.onClick(); };
      el.append(button);
    }
  }

  _pause(toast) {
    if (!toast.timer) return;
    clearTimeout(toast.timer);
    toast.timer = null;
    toast.remaining -= performance.now() - toast.startedAt;
  }

  _resume(toast) {
    clearTimeout(toast.timer);
    toast.timer = null;
    if (toast.remaining === Infinity || document.hidden || this.expanded) return;
    toast.startedAt = performance.now();
    toast.timer = setTimeout(() => this.dismiss(toast.id), Math.max(0, toast.remaining));
  }

  /** Positions are CSS's job; this only says who is where in the stack. */
  _layout() {
    let offset = 0;
    this.toasts.forEach((toast, i) => {
      const { style, dataset } = toast.el;
      style.setProperty('--i', i);
      style.setProperty('--h', `${toast.height}px`);
      style.setProperty('--offset', `${offset}px`);
      style.zIndex = String(this.toasts.length - i);
      dataset.front = String(i === 0);
      dataset.visible = String(i < TOAST.VISIBLE);
      offset += toast.height + TOAST.GAP;
    });
    const front = this.toasts[0]?.height || 0;
    this.list.style.setProperty('--front-h', `${front}px`);
    this.list.dataset.expanded = String(this.expanded);
    // Notification cards share the top of a phone screen; they step down.
    const top = this.list.dataset.side === 'top' && front;
    document.documentElement.style.setProperty('--toaster-h', top ? `${front + 8}px` : '0px');
  }

  _bindSwipe(toast) {
    const { el } = toast;
    let start = null;
    el.addEventListener('pointerdown', (e) => {
      if (e.button > 0 || e.target.closest('button')) return;
      start = { x: e.clientX, y: e.clientY, at: performance.now(), axis: null };
      el.setPointerCapture?.(e.pointerId);
      this._pause(toast);
    });
    el.addEventListener('pointermove', (e) => {
      if (!start) return;
      let x = e.clientX - start.x, y = e.clientY - start.y;
      if (!start.axis && Math.max(Math.abs(x), Math.abs(y)) > 1) start.axis = Math.abs(x) > Math.abs(y) ? 'x' : 'y';
      if (start.axis === 'x') y = 0;
      else {
        x = 0;
        // Towards the edge it follows the finger; away from it, it resists.
        const away = this.list.dataset.side === 'top' ? y > 0 : y < 0;
        if (away) y *= 1 / (1.5 + Math.abs(y) / 20);
      }
      start.dx = x; start.dy = y;
      el.dataset.swiping = 'true';
      el.style.setProperty('--swipe-x', `${x}px`);
      el.style.setProperty('--swipe-y', `${y}px`);
    });
    const end = (e) => {
      if (!start) return;
      const { dx = 0, dy = 0, at, axis } = start;
      start = null;
      const distance = Math.abs(axis === 'x' ? dx : dy);
      const outward = axis === 'x' || (this.list.dataset.side === 'top' ? dy < 0 : dy > 0);
      const fast = distance / Math.max(1, performance.now() - at) > TOAST.SWIPE_VELOCITY;
      if (e.type === 'pointerup' && outward && distance > 4 && (distance >= TOAST.SWIPE_PX || fast)) {
        el.dataset.swipeOut = axis === 'x' ? (dx > 0 ? 'right' : 'left') : 'edge';
        this.dismiss(toast.id);
        return;
      }
      delete el.dataset.swiping;
      el.style.removeProperty('--swipe-x');
      el.style.removeProperty('--swipe-y');
      this._resume(toast);
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }
}

const toaster = new Toaster();
