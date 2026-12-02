// Visor 2D sobre canvas: desplazamiento y zoom táctil, pintado repartido en cuadros
// y herramienta de medición con referencia a vértices.
import { CAP_RATIO } from './metrics';
import { Painter, PaintOptions, paintSpace } from './paint';
import type { Drawing, Space } from './scene';

const FONT_PX = 100;
export const FONT_FAMILY = '"Visor Sans", Arial, Helvetica, sans-serif';
const NO_DASH: number[] = [];

const css = (rgb: number) => '#' + (rgb & 0xffffff).toString(16).padStart(6, '0');

export class CanvasPainter implements Painter {
  private font = '';
  constructor(private ctx: CanvasRenderingContext2D) {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  }
  beginStroke(rgb: number, width: number, dash: number[] | null) {
    const c = this.ctx;
    c.beginPath();
    c.strokeStyle = css(rgb);
    c.lineWidth = width;
    c.setLineDash(dash || NO_DASH);
  }
  moveTo(x: number, y: number) {
    this.ctx.moveTo(x, y);
  }
  lineTo(x: number, y: number) {
    this.ctx.lineTo(x, y);
  }
  curveTo(x1: number, y1: number, x2: number, y2: number, x: number, y: number) {
    this.ctx.bezierCurveTo(x1, y1, x2, y2, x, y);
  }
  endStroke() {
    this.ctx.stroke();
  }
  beginFill(rgb: number, alpha: number) {
    const c = this.ctx;
    c.beginPath();
    c.fillStyle = css(rgb);
    c.globalAlpha = alpha;
  }
  closeRing() {
    this.ctx.closePath();
  }
  endFill() {
    this.ctx.fill('evenodd');
    this.ctx.globalAlpha = 1;
  }
  text(text: string, a: number, b: number, c: number, d: number, e: number, f: number, rgb: number, bold: boolean, italic: boolean) {
    const ctx = this.ctx;
    const k = 1 / (FONT_PX * CAP_RATIO);
    const font = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}${FONT_PX}px ${FONT_FAMILY}`;
    if (font !== this.font) {
      ctx.font = font;
      this.font = font;
    }
    ctx.fillStyle = css(rgb);
    // El texto del canvas crece hacia abajo; el sistema local del dibujo, hacia arriba
    ctx.setTransform(a * k, b * k, -c * k, -d * k, e, f);
    ctx.fillText(text, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }
  pushClip(x0: number, y0: number, x1: number, y1: number) {
    const c = this.ctx;
    c.save();
    c.beginPath();
    c.rect(x0, y0, x1 - x0, y1 - y0);
    c.clip();
  }
  popClip() {
    this.ctx.restore();
    this.ctx.lineCap = 'round';
    this.ctx.lineJoin = 'round';
    this.font = '';
  }
}

export interface MeasureInfo {
  points: number;
  /** Longitud del último tramo y total acumulado, en unidades del dibujo. */
  last: number;
  total: number;
  /** Área del polígono (≥ 3 puntos) o 0. */
  area: number;
  dx: number;
  dy: number;
  /** Último punto marcado. */
  x: number;
  y: number;
}

interface ViewState {
  /** Píxeles de dispositivo por unidad del dibujo. */
  s: number;
  tx: number;
  ty: number;
}

export class View2D {
  readonly canvas: HTMLCanvasElement;
  private overlay: HTMLCanvasElement;
  private back: HTMLCanvasElement;
  private drawing: Drawing | null = null;
  private spaceIndex = 0;
  private layerVisible: boolean[] = [];
  private light = false;
  private showLineweights = false;
  private dpr = 1;
  private view: ViewState = { s: 1, tx: 0, ty: 0 };
  /** Vista con la que se pintó el cuadro que hay en pantalla. */
  private shown: ViewState | null = null;
  private job: { gen: Generator<void, void, void>; view: ViewState; started: number } | null = null;
  private raf = 0;
  private dirty = false;
  private pointers = new Map<number, { x: number; y: number }>();
  private tapStart: { x: number; y: number; t: number; moved: boolean } | null = null;
  private lastTap = 0;
  private resizeObs: ResizeObserver;
  private measuring = false;
  private measurePts: number[] = [];
  private destroyed = false;

  onMeasure: ((info: MeasureInfo | null) => void) | null = null;
  onViewChange: (() => void) | null = null;
  onFirstPaint: (() => void) | null = null;

  constructor(private host: HTMLElement) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'cad-canvas';
    this.overlay = document.createElement('canvas');
    this.overlay.className = 'cad-overlay';
    this.back = document.createElement('canvas');
    host.appendChild(this.canvas);
    host.appendChild(this.overlay);
    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(host);
    this.resize();
    this.bindInput();
  }

  destroy() {
    this.destroyed = true;
    this.resizeObs.disconnect();
    cancelAnimationFrame(this.raf);
    this.job = null;
    this.canvas.remove();
    this.overlay.remove();
  }

  // ───────────── estado público ─────────────

  setDrawing(d: Drawing) {
    this.drawing = d;
    this.layerVisible = d.layers.map((l) => !l.off && !l.frozen);
    this.spaceIndex = 0;
    this.measurePts = [];
    this.fit();
  }

  get space(): Space | null {
    return this.drawing ? this.drawing.spaces[this.spaceIndex] : null;
  }
  get currentSpaceIndex() {
    return this.spaceIndex;
  }
  get layers(): boolean[] {
    return this.layerVisible;
  }
  get isLight() {
    return this.light;
  }
  get lineweights() {
    return this.showLineweights;
  }

  setSpace(i: number) {
    if (!this.drawing || i < 0 || i >= this.drawing.spaces.length) return;
    this.spaceIndex = i;
    this.clearMeasure();
    this.fit();
  }

  setLayerVisible(i: number, v: boolean) {
    this.layerVisible[i] = v;
    this.invalidate();
  }
  setAllLayers(v: boolean) {
    this.layerVisible.fill(v);
    this.invalidate();
  }

  setLight(light: boolean) {
    this.light = light;
    this.host.classList.toggle('light', light);
    this.invalidate();
    this.drawOverlay();
  }

  setLineweights(on: boolean) {
    this.showLineweights = on;
    this.invalidate();
  }

  /** Extensión a encuadrar: la del espacio, incluyendo lo que muestran sus ventanas. */
  spaceExtents(): [number, number, number, number] | null {
    const sp = this.space;
    if (!sp) return null;
    let b = sp.bbox ? ([...sp.bbox] as [number, number, number, number]) : null;
    for (const vp of sp.viewports) {
      if (!b) b = [vp.x0, vp.y0, vp.x1, vp.y1];
      else b = [Math.min(b[0], vp.x0), Math.min(b[1], vp.y0), Math.max(b[2], vp.x1), Math.max(b[3], vp.y1)];
    }
    return b;
  }

  fit() {
    this.zoomToRect(this.spaceExtents());
  }

  /** Encuadra el rectángulo dado [minx, miny, maxx, maxy] con un pequeño margen. */
  zoomToRect(b: [number, number, number, number] | null) {
    const w = this.canvas.width;
    const h = this.canvas.height;
    if (!b || w === 0 || h === 0) {
      this.invalidate();
      return;
    }
    const bw = Math.max(b[2] - b[0], 1e-9);
    const bh = Math.max(b[3] - b[1], 1e-9);
    const margin = 0.06;
    const s = Math.min((w * (1 - 2 * margin)) / bw, (h * (1 - 2 * margin)) / bh);
    this.view = { s, tx: w / 2 - s * (b[0] + bw / 2), ty: h / 2 + s * (b[1] + bh / 2) };
    this.viewChanged();
  }

  /** Rectángulo del dibujo actualmente visible [minx, miny, maxx, maxy]. */
  visibleRect(): [number, number, number, number] {
    const { s, tx, ty } = this.view;
    const w = this.canvas.width;
    const h = this.canvas.height;
    return [(0 - tx) / s, (ty - h) / s, (w - tx) / s, (ty - 0) / s];
  }

  zoomBy(factor: number) {
    this.zoomAt(this.canvas.width / 2, this.canvas.height / 2, factor);
  }

  // ───────────── medición ─────────────

  setMeasuring(on: boolean) {
    this.measuring = on;
    if (!on) this.clearMeasure();
    this.host.classList.toggle('measuring', on);
  }
  get isMeasuring() {
    return this.measuring;
  }
  clearMeasure() {
    this.measurePts = [];
    this.drawOverlay();
    this.onMeasure?.(null);
  }
  undoMeasure() {
    this.measurePts.length = Math.max(0, this.measurePts.length - 2);
    this.drawOverlay();
    this.emitMeasure();
  }

  private emitMeasure() {
    const p = this.measurePts;
    const n = p.length / 2;
    if (n === 0) {
      this.onMeasure?.(null);
      return;
    }
    let total = 0;
    let last = 0;
    for (let i = 1; i < n; i++) {
      last = Math.hypot(p[i * 2] - p[i * 2 - 2], p[i * 2 + 1] - p[i * 2 - 1]);
      total += last;
    }
    let area = 0;
    if (n >= 3) {
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        area += p[i * 2] * p[j * 2 + 1] - p[j * 2] * p[i * 2 + 1];
      }
      area = Math.abs(area) / 2;
    }
    const dx = n >= 2 ? p[n * 2 - 2] - p[n * 2 - 4] : 0;
    const dy = n >= 2 ? p[n * 2 - 1] - p[n * 2 - 3] : 0;
    this.onMeasure?.({ points: n, last, total, area, dx, dy, x: p[n * 2 - 2], y: p[n * 2 - 1] });
  }

  /** Vértice visible más cercano al punto dado (coordenadas del dibujo) dentro de la tolerancia. */
  private snap(wx: number, wy: number, tol: number): [number, number] | null {
    const sp = this.space;
    if (!sp) return null;
    let best = tol * tol;
    let bx = 0;
    let by = 0;
    let found = false;
    for (const b of sp.strokes) {
      if (!this.layerVisible[b.layer]) continue;
      const co = b.coords;
      const starts = b.starts;
      const curved = b.curved;
      for (let i = 0, n = starts.length - 1; i < n; i++) {
        const s = starts[i];
        const t = starts[i + 1];
        const step = curved[i] ? 3 : 1;
        for (let k = s; k < t; k += step) {
          const dx = co[k * 2] - wx;
          if (dx > tol || dx < -tol) continue;
          const dy = co[k * 2 + 1] - wy;
          const d2 = dx * dx + dy * dy;
          if (d2 < best) {
            best = d2;
            bx = co[k * 2];
            by = co[k * 2 + 1];
            found = true;
          }
        }
      }
    }
    return found ? [bx, by] : null;
  }

  private tap(px: number, py: number) {
    if (!this.measuring) return;
    const { s, tx, ty } = this.view;
    let wx = (px - tx) / s;
    let wy = (ty - py) / s;
    const hit = this.snap(wx, wy, (22 * this.dpr) / s);
    if (hit) [wx, wy] = hit;
    this.measurePts.push(wx, wy);
    this.drawOverlay(!!hit);
    this.emitMeasure();
  }

  private drawOverlay(snapped = false) {
    const c = this.overlay.getContext('2d')!;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, this.overlay.width, this.overlay.height);
    const p = this.measurePts;
    const n = p.length / 2;
    if (n === 0) return;
    const { s, tx, ty } = this.view;
    const dpr = this.dpr;
    const X = (i: number) => s * p[i * 2] + tx;
    const Y = (i: number) => ty - s * p[i * 2 + 1];
    const accent = '#ffb000';
    if (n >= 3) {
      c.beginPath();
      for (let i = 0; i < n; i++) (i ? c.lineTo(X(i), Y(i)) : c.moveTo(X(i), Y(i)));
      c.closePath();
      c.fillStyle = 'rgba(255,176,0,0.14)';
      c.fill();
    }
    c.lineWidth = 2 * dpr;
    c.strokeStyle = accent;
    c.beginPath();
    for (let i = 0; i < n; i++) (i ? c.lineTo(X(i), Y(i)) : c.moveTo(X(i), Y(i)));
    c.stroke();
    for (let i = 0; i < n; i++) {
      c.beginPath();
      c.arc(X(i), Y(i), (i === n - 1 ? 5 : 3.5) * dpr, 0, Math.PI * 2);
      c.fillStyle = i === n - 1 ? accent : this.light ? '#fff' : '#111';
      c.fill();
      c.stroke();
    }
    if (snapped) {
      // Marca de referencia a vértice
      const r = 9 * dpr;
      c.strokeRect(X(n - 1) - r, Y(n - 1) - r, r * 2, r * 2);
    }
  }

  // ───────────── entrada táctil ─────────────

  private local(ev: { clientX: number; clientY: number }): { x: number; y: number } {
    const r = this.host.getBoundingClientRect();
    return { x: (ev.clientX - r.left) * this.dpr, y: (ev.clientY - r.top) * this.dpr };
  }

  private zoomAt(px: number, py: number, factor: number) {
    const v = this.view;
    const ext = this.spaceExtents();
    // Límites de zoom relativos al tamaño del dibujo
    if (ext) {
      const size = Math.max(ext[2] - ext[0], ext[3] - ext[1], 1e-9);
      const fitS = Math.min(this.canvas.width, this.canvas.height) / size;
      const ns = v.s * factor;
      if (ns < fitS * 1e-3 || ns > fitS * 1e7) return;
    }
    this.view = { s: v.s * factor, tx: px - (px - v.tx) * factor, ty: py - (py - v.ty) * factor };
    this.viewChanged();
  }

  private bindInput() {
    const el = this.overlay;
    el.addEventListener('pointerdown', (ev) => {
      el.setPointerCapture(ev.pointerId);
      const p = this.local(ev);
      this.pointers.set(ev.pointerId, p);
      this.tapStart = this.pointers.size === 1 ? { x: p.x, y: p.y, t: performance.now(), moved: false } : null;
    });
    el.addEventListener('pointermove', (ev) => {
      const prev = this.pointers.get(ev.pointerId);
      if (!prev) return;
      const p = this.local(ev);
      if (this.pointers.size === 1) {
        if (this.tapStart && Math.hypot(p.x - this.tapStart.x, p.y - this.tapStart.y) > 10 * this.dpr) this.tapStart.moved = true;
        if (!this.tapStart || this.tapStart.moved) {
          this.view = { s: this.view.s, tx: this.view.tx + p.x - prev.x, ty: this.view.ty + p.y - prev.y };
          this.viewChanged();
        }
      } else if (this.pointers.size === 2) {
        let other: { x: number; y: number } | null = null;
        for (const [id, q] of this.pointers) if (id !== ev.pointerId) other = q;
        if (other) {
          const d0 = Math.hypot(prev.x - other.x, prev.y - other.y);
          const d1 = Math.hypot(p.x - other.x, p.y - other.y);
          const c0x = (prev.x + other.x) / 2, c0y = (prev.y + other.y) / 2;
          const c1x = (p.x + other.x) / 2, c1y = (p.y + other.y) / 2;
          this.view = { s: this.view.s, tx: this.view.tx + c1x - c0x, ty: this.view.ty + c1y - c0y };
          if (d0 > 1 && d1 > 1) this.zoomAt(c1x, c1y, d1 / d0);
          else this.viewChanged();
        }
      }
      this.pointers.set(ev.pointerId, p);
    });
    const end = (ev: PointerEvent) => {
      if (!this.pointers.has(ev.pointerId)) return;
      this.pointers.delete(ev.pointerId);
      const ts = this.tapStart;
      this.tapStart = null;
      if (ev.type === 'pointerup' && ts && !ts.moved && performance.now() - ts.t < 450) {
        const now = performance.now();
        if (!this.measuring && now - this.lastTap < 320) {
          this.zoomAt(ts.x, ts.y, 2);
          this.lastTap = 0;
        } else {
          this.lastTap = now;
          this.tap(ts.x, ts.y);
        }
      }
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener(
      'wheel',
      (ev) => {
        ev.preventDefault();
        const p = this.local(ev);
        this.zoomAt(p.x, p.y, Math.exp(-ev.deltaY * 0.0015));
      },
      { passive: false }
    );
  }

  // ───────────── pintado ─────────────

  private resize() {
    if (this.destroyed) return;
    const r = this.host.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const w = Math.max(1, Math.round(r.width * dpr));
    const h = Math.max(1, Math.round(r.height * dpr));
    if (w === this.canvas.width && h === this.canvas.height && dpr === this.dpr) return;
    const old = { w: this.canvas.width, h: this.canvas.height };
    const hadView = this.shown !== null;
    this.dpr = dpr;
    for (const c of [this.canvas, this.overlay, this.back]) {
      c.width = w;
      c.height = h;
    }
    for (const c of [this.canvas, this.overlay]) {
      c.style.width = r.width + 'px';
      c.style.height = r.height + 'px';
    }
    this.shown = null;
    this.canvas.style.transform = '';
    if (hadView && old.w > 1 && old.h > 1) {
      // Se conserva el centro de la vista al girar o redimensionar
      this.view = { s: this.view.s, tx: this.view.tx + (w - old.w) / 2, ty: this.view.ty + (h - old.h) / 2 };
      this.viewChanged();
    } else this.fit();
  }

  private viewChanged() {
    this.applyCssTransform();
    this.drawOverlay();
    this.invalidate();
    this.onViewChange?.();
  }

  /** Mientras llega el cuadro nuevo, el anterior se mueve y escala con CSS. */
  private applyCssTransform() {
    const sh = this.shown;
    if (!sh) return;
    const v = this.view;
    const r = v.s / sh.s;
    const dx = (v.tx - r * sh.tx) / this.dpr;
    const dy = (v.ty - r * sh.ty) / this.dpr;
    this.canvas.style.transform = r === 1 && dx === 0 && dy === 0 ? '' : `translate(${dx}px, ${dy}px) scale(${r})`;
  }

  invalidate() {
    if (this.destroyed) return;
    this.dirty = true;
    if (!this.raf) this.raf = requestAnimationFrame(() => this.frame());
  }

  private paintOptions(): PaintOptions {
    const dpr = this.dpr;
    return {
      layerVisible: this.layerVisible,
      fg: this.light ? 0x000000 : 0xffffff,
      lightBackground: this.light,
      colorMode: 'color',
      unitsPerMm: 3.78 * dpr,
      defaultWidth: dpr,
      minWidth: dpr,
      useLineweights: this.showLineweights,
      cull: [0, 0, this.canvas.width, this.canvas.height],
      textGreek: 3.2 * dpr,
      textSkip: 0.7 * dpr,
      pixel: dpr
    };
  }

  private startJob() {
    const d = this.drawing;
    const sp = this.space;
    this.dirty = false;
    const ctx = this.back.getContext('2d', { alpha: false })!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = this.light ? '#ffffff' : '#101418';
    ctx.fillRect(0, 0, this.back.width, this.back.height);
    const view = { ...this.view };
    if (!d || !sp) {
      this.job = { gen: (function* () {})(), view, started: performance.now() };
      return;
    }
    const painter = new CanvasPainter(ctx);
    const gen = paintSpace(painter, d, sp, [view.s, 0, 0, -view.s, view.tx, view.ty], this.paintOptions());
    this.job = { gen, view, started: performance.now() };
  }

  private frame() {
    this.raf = 0;
    if (this.destroyed) return;
    const now = performance.now();
    // Un trabajo en curso que lleva poco se deja terminar aunque la vista haya cambiado;
    // si ya es viejo se descarta para no mostrar un cuadro desfasado.
    if (this.job && this.dirty && now - this.job.started > 260) this.job = null;
    if (!this.job) {
      if (!this.dirty) return;
      this.startJob();
    }
    const job = this.job!;
    const deadline = performance.now() + 11;
    let done = false;
    try {
      do {
        done = !!job.gen.next().done;
      } while (!done && performance.now() < deadline);
    } catch (err) {
      console.error('Error al pintar', err);
      done = true;
    }
    if (done) {
      const front = this.canvas.getContext('2d', { alpha: false })!;
      front.setTransform(1, 0, 0, 1, 0, 0);
      front.drawImage(this.back, 0, 0);
      const first = this.shown === null;
      this.shown = job.view;
      this.job = null;
      this.applyCssTransform();
      if (first) this.onFirstPaint?.();
    }
    if (this.job || this.dirty) this.raf = requestAnimationFrame(() => this.frame());
  }

  /** Factor de escala actual: unidades del dibujo por píxel CSS. */
  unitsPerCssPixel(): number {
    return this.dpr / this.view.s;
  }
}
