// ============================================
// NŪR — Drawer: the drag behind every bottom sheet
// ============================================
//
// The release rules, thresholds and rubber band of Vaul 1.1.2
// (github.com/emilkowalski/vaul, MIT © Emil Kowalski), without React. The
// stylesheet owns the open and closed poses; this only moves the element
// while a finger is on it and decides where it goes afterwards.
//
// Snap points are fractions of the element's height, lowest first. The offset
// of the current one is published as --snap-y for the stylesheet to use.

const DRAWER = {
  VELOCITY: 0.4,        // px per ms: faster than this is a flick
  VELOCITY_FAR: 2,      // a throw: past every snap point at once
  CLOSE_FRACTION: 0.25, // pulled down by a quarter of what is visible
  EDGE_PX: 28,          // the grabber strip along the top edge
};

class Drawer {
  /**
   * @param {HTMLElement} el
   * @param {object} o
   * @param {HTMLElement} [o.head]     drags from here straight away
   * @param {HTMLElement} [o.scroller] drags only when scrolled to its top
   * @param {number[]} [o.snaps]       e.g. [0.6, 1]
   * @param {() => void} o.onClose
   * @param {() => boolean} [o.enabled]
   */
  constructor(el, { head = null, scroller = null, snaps = [1], onClose, enabled = () => true }) {
    Object.assign(this, { el, head, scroller, snaps, onClose, enabled });
    this.snap = snaps.length - 1;
    this._bindPointer();
    if (scroller) this._bindTouch();
  }

  static dampen(v) { return 8 * (Math.log(v + 1) - 2); }

  /** Pixels the element is pushed down by at a snap point. */
  offset(index = this.snap) { return Math.round((1 - this.snaps[index]) * this.el.offsetHeight); }

  snapTo(index) {
    this.snap = Math.max(0, Math.min(this.snaps.length - 1, index));
    this.el.style.setProperty('--snap-y', `${this.offset()}px`);
    this.el.dataset.snap = this.snap === this.snaps.length - 1 ? 'full' : 'peek';
    this._settle();
  }

  /** Hand the element back to the stylesheet; its transition does the rest. */
  _settle() {
    this.el.style.transition = '';
    this.el.style.transform = '';
  }

  _begin(y) {
    this._from = { y, at: performance.now(), base: this.snaps.length > 1 ? this.offset() : 0 };
    this._dy = 0;
    this.el.style.transition = 'none';
  }

  _follow(y) {
    this._dy = y - this._from.y;
    const { base } = this._from;
    let at = base + this._dy;
    // Above the highest point it only gives a little.
    if (at < 0) at = Math.min(-Drawer.dampen(-at), 0);
    this.el.style.transform = `translate3d(0, ${at}px, 0)`;
  }

  _release() {
    const dy = this._dy;
    const velocity = Math.abs(dy) / Math.max(1, performance.now() - this._from.at);
    const visible = Math.min(this.el.offsetHeight - this._from.base, window.innerHeight);
    const next = Drawer.decide({ dy, velocity, visible, base: this._from.base, snap: this.snap, offsets: this.snaps.map((_, i) => this.offset(i)) });
    this._from = null;
    if (next === 'close') { this.onClose(); return; }
    if (this.snaps.length > 1) this.snapTo(next);
    else this._settle();
  }

  /** Pure: where does a released sheet go? A snap index, or 'close'. */
  static decide({ dy, velocity, visible, base, snap, offsets }) {
    const last = offsets.length - 1;
    const down = dy > 0;
    if (Math.abs(dy) < 5) return snap;
    if (down && snap === 0 && (velocity > DRAWER.VELOCITY || dy >= visible * DRAWER.CLOSE_FRACTION)) return 'close';
    if (velocity > DRAWER.VELOCITY_FAR) return down ? 'close' : last;
    if (velocity > DRAWER.VELOCITY) return Math.max(0, Math.min(last, snap + (down ? -1 : 1)));
    const at = base + dy;
    return offsets.reduce((best, o, i) => (Math.abs(o - at) < Math.abs(offsets[best] - at) ? i : best), 0);
  }

  // Pointer events for the header and the grabber (mouse, pen, touch).
  // CSS gives those touch-action: none.
  _bindPointer() {
    const { el } = this;
    let id = null;
    el.addEventListener('pointerdown', (e) => {
      if (e.button > 0 || !this.enabled() || e.target.closest('button, a, input, label')) return;
      const inHead = this.head?.contains(e.target);
      if (!inHead && e.clientY - el.getBoundingClientRect().top > DRAWER.EDGE_PX) return;
      id = e.pointerId;
      el.setPointerCapture?.(id);
      this._begin(e.clientY);
    });
    el.addEventListener('pointermove', (e) => { if (e.pointerId === id && this._from) this._follow(e.clientY); });
    const up = (e) => {
      if (e.pointerId !== id) return;
      id = null;
      if (this._from) this._release();
    };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  // Content: a pull that the scroller cannot use moves the sheet instead.
  // Touch events, because only a non-passive touchmove can take a gesture
  // away from the browser's own scrolling.
  _bindTouch() {
    const { scroller } = this;
    let touch = null;
    scroller.addEventListener('touchstart', (e) => {
      touch = e.touches.length === 1 && this.enabled() && !this._from
        ? { y: e.touches[0].clientY, x: e.touches[0].clientX, dragging: false } : null;
    }, { passive: true });
    scroller.addEventListener('touchmove', (e) => {
      if (!touch) return;
      const { clientX, clientY } = e.touches[0];
      if (!touch.dragging) {
        const dy = clientY - touch.y, dx = Math.abs(clientX - touch.x);
        if (Math.abs(dy) <= 6 && dx <= 6) return;
        const vertical = Math.abs(dy) > dx;
        const expandable = this.snap < this.snaps.length - 1;
        if (!vertical || !(dy > 0 ? scroller.scrollTop <= 0 : expandable) || this._from) { touch = null; return; }
        touch.dragging = true;
        this._begin(clientY);
      }
      e.preventDefault();
      this._follow(clientY);
    }, { passive: false });
    const end = () => {
      if (touch?.dragging && this._from) this._release();
      touch = null;
    };
    scroller.addEventListener('touchend', end);
    scroller.addEventListener('touchcancel', end);
  }
}
