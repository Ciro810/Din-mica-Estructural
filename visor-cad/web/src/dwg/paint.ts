// Pintado de la escena sobre un "Painter" abstracto. El mismo recorrido sirve para
// el canvas de pantalla y para el PDF vectorial, así lo exportado coincide con lo visto.
import { FG } from './aci';
import type { Mat } from './geom';
import { mul } from './geom';
import type { Drawing, Space } from './scene';

export interface Painter {
  /** Empieza un grupo de trazos. width y dash en unidades del dispositivo. */
  beginStroke(rgb: number, width: number, dash: number[] | null): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  curveTo(x1: number, y1: number, x2: number, y2: number, x: number, y: number): void;
  endStroke(): void;
  beginFill(rgb: number, alpha: number): void;
  closeRing(): void;
  endFill(): void;
  /** Matriz (a,b,c,d,e,f) del sistema local del texto (unidad = altura de mayúsculas, y hacia arriba) al dispositivo. */
  text(text: string, a: number, b: number, c: number, d: number, e: number, f: number, rgb: number, bold: boolean, italic: boolean): void;
  /** Recorte rectangular en coordenadas del dispositivo. */
  pushClip(x0: number, y0: number, x1: number, y1: number): void;
  popClip(): void;
}

export type ColorMode = 'color' | 'mono' | 'gray';

export interface PaintOptions {
  /** Visibilidad por índice de capa. */
  layerVisible: ArrayLike<boolean | number>;
  /** Color de primer plano (ACI 7) y si el fondo es claro. */
  fg: number;
  lightBackground: boolean;
  colorMode: ColorMode;
  /** Unidades de dispositivo por milímetro de grosor de línea. */
  unitsPerMm: number;
  /** Grosor (en unidades de dispositivo) para líneas sin grosor asignado y mínimo general. */
  defaultWidth: number;
  minWidth: number;
  /** Si es false todos los trazos usan defaultWidth (pantalla sin grosores). */
  useLineweights: boolean;
  /** Rectángulo visible en dispositivo [x0,y0,x1,y1] para descartar lo que queda fuera. */
  cull: [number, number, number, number];
  /** Tamaño de texto (alto de mayúsculas, en dispositivo) bajo el cual se simplifica / omite. */
  textGreek: number;
  textSkip: number;
  /** Omitir capas marcadas como no imprimibles. */
  plotOnly?: boolean;
  /** Tamaño aproximado de un píxel en unidades de dispositivo (1 en pantalla). */
  pixel: number;
}

const lum = (rgb: number) => (0.299 * ((rgb >> 16) & 255) + 0.587 * ((rgb >> 8) & 255) + 0.114 * (rgb & 255)) / 255;

/** Ajusta un color del dibujo al fondo y al modo de color elegidos. */
export function mapColor(rgb: number, o: PaintOptions): number {
  if (o.colorMode === 'mono' || rgb === FG) return o.fg;
  if (o.colorMode === 'gray') {
    let g = Math.round(lum(rgb) * 255);
    if (o.lightBackground) g = Math.min(g, 150);
    return (g << 16) | (g << 8) | g;
  }
  const l = lum(rgb);
  if (o.lightBackground) {
    // Blancos y amarillos no se leen sobre papel: se oscurecen
    if (l > 0.93) return o.fg;
    if (l > 0.72) {
      const k = 0.62;
      return (Math.round(((rgb >> 16) & 255) * k) << 16) | (Math.round(((rgb >> 8) & 255) * k) << 8) | Math.round((rgb & 255) * k);
    }
  } else if (l < 0.1) {
    return 0x8a8a8a; // negro sobre fondo oscuro
  }
  return rgb;
}

/**
 * Pinta un espacio. Es un generador: cede el control cada cierto volumen de trabajo
 * para que quien lo conduce pueda repartir el pintado en varios cuadros.
 */
export function* paintSpace(p: Painter, drawing: Drawing, space: Space, xf: Mat, o: PaintOptions, depth = 0): Generator<void, void, void> {
  const layers = drawing.layers;
  const vis = (li: number) => !!o.layerVisible[li] && !(o.plotOnly && layers[li] && !layers[li].plot);
  const [a, b, c, d, e, f] = xf;
  const sc = Math.sqrt(Math.abs(a * d - b * c));
  const [cx0, cy0, cx1, cy1] = o.cull;
  let work = 0;

  // Las ventanas de un layout muestran el espacio modelo por debajo del papel
  if (depth === 0 && space.viewports.length) {
    const model = drawing.spaces[0];
    for (const vp of space.viewports) {
      if (!model) continue;
      const p0x = a * vp.x0 + c * vp.y0 + e, p0y = b * vp.x0 + d * vp.y0 + f;
      const p1x = a * vp.x1 + c * vp.y1 + e, p1y = b * vp.x1 + d * vp.y1 + f;
      const x0 = Math.min(p0x, p1x), x1 = Math.max(p0x, p1x), y0 = Math.min(p0y, p1y), y1 = Math.max(p0y, p1y);
      if (x1 < cx0 || x0 > cx1 || y1 < cy0 || y0 > cy1) continue;
      let lv = o.layerVisible;
      if (vp.frozen.length) {
        const copy = Array.from(o.layerVisible as ArrayLike<boolean>);
        for (const li of vp.frozen) copy[li] = false;
        lv = copy;
      }
      p.pushClip(x0, y0, x1, y1);
      const sub: PaintOptions = { ...o, layerVisible: lv, cull: [Math.max(cx0, x0), Math.max(cy0, y0), Math.min(cx1, x1), Math.min(cy1, y1)] };
      yield* paintSpace(p, drawing, model, mul(xf, vp.m as Mat), sub, 1);
      p.popClip();
    }
  }

  // 1) Rellenos
  for (const fb of space.fills) {
    if (!vis(fb.layer)) continue;
    const co = fb.coords;
    const rings = fb.rings;
    const polys = fb.polys;
    const np = polys.length - 1;
    for (let pi = 0; pi < np; pi++) {
      const r0 = polys[pi];
      const r1 = polys[pi + 1];
      // Descarte por caja del polígono
      let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
      const v0 = rings[r0];
      const v1 = rings[r1];
      for (let i = v0; i < v1; i++) {
        const x = co[i * 2], y = co[i * 2 + 1];
        const X = a * x + c * y + e, Y = b * x + d * y + f;
        if (X < minx) minx = X;
        if (X > maxx) maxx = X;
        if (Y < miny) miny = Y;
        if (Y > maxy) maxy = Y;
      }
      if (maxx < cx0 || minx > cx1 || maxy < cy0 || miny > cy1) continue;
      // Cada polígono se rellena por separado para que la regla par-impar no los mezcle
      p.beginFill(mapColor(fb.color, o), fb.alpha);
      for (let r = r0; r < r1; r++) {
        const s = rings[r];
        const t = rings[r + 1];
        for (let i = s; i < t; i++) {
          const x = co[i * 2], y = co[i * 2 + 1];
          const X = a * x + c * y + e, Y = b * x + d * y + f;
          if (i === s) p.moveTo(X, Y);
          else p.lineTo(X, Y);
        }
        p.closeRing();
      }
      p.endFill();
      work += v1 - v0;
      if (work > 20000) {
        work = 0;
        yield;
      }
    }
  }

  // 2) Trazos
  for (const sb of space.strokes) {
    if (!vis(sb.layer)) continue;
    let width = o.defaultWidth;
    if (sb.ww > 0) width = Math.max(sb.ww * sc, o.minWidth);
    else if (o.useLineweights && sb.lw > 0) width = Math.max(sb.lw * o.unitsPerMm, o.minWidth);
    else if (o.useLineweights && sb.lw === 0) width = o.minWidth;
    let dash: number[] | null = null;
    if (sb.dash) {
      let period = 0;
      for (const v of sb.dash) period += v;
      // Los patrones más pequeños que ~3 píxeles se ven continuos: se evita el coste
      if (period * sc > 3 * o.pixel) dash = sb.dash.map((v) => Math.max(v * sc, v > 0 ? 0.35 * o.pixel : 0));
    }
    const co = sb.coords;
    const starts = sb.starts;
    const curved = sb.curved;
    const n = starts.length - 1;
    let open = false;
    let inPath = 0;
    for (let i = 0; i < n; i++) {
      const s = starts[i];
      const t = starts[i + 1];
      // Descarte por caja (los puntos de control acotan la curva)
      let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
      for (let k = s; k < t; k++) {
        const x = co[k * 2], y = co[k * 2 + 1];
        const X = a * x + c * y + e, Y = b * x + d * y + f;
        if (X < minx) minx = X;
        if (X > maxx) maxx = X;
        if (Y < miny) miny = Y;
        if (Y > maxy) maxy = Y;
      }
      const pad = width;
      if (maxx < cx0 - pad || minx > cx1 + pad || maxy < cy0 - pad || miny > cy1 + pad) continue;
      if (!open) {
        p.beginStroke(mapColor(sb.color, o), width, dash);
        open = true;
      }
      const x = co[s * 2], y = co[s * 2 + 1];
      p.moveTo(a * x + c * y + e, b * x + d * y + f);
      if (curved[i]) {
        // Curvas diminutas en pantalla se sustituyen por su cuerda
        if (maxx - minx < 1.5 * o.pixel && maxy - miny < 1.5 * o.pixel) {
          const lx = co[(t - 1) * 2], ly = co[(t - 1) * 2 + 1];
          p.lineTo(a * lx + c * ly + e, b * lx + d * ly + f);
        } else {
          for (let k = s + 1; k + 2 < t; k += 3) {
            const x1 = co[k * 2], y1 = co[k * 2 + 1];
            const x2 = co[k * 2 + 2], y2 = co[k * 2 + 3];
            const x3 = co[k * 2 + 4], y3 = co[k * 2 + 5];
            p.curveTo(a * x1 + c * y1 + e, b * x1 + d * y1 + f, a * x2 + c * y2 + e, b * x2 + d * y2 + f, a * x3 + c * y3 + e, b * x3 + d * y3 + f);
          }
        }
      } else {
        for (let k = s + 1; k < t; k++) {
          const xk = co[k * 2], yk = co[k * 2 + 1];
          p.lineTo(a * xk + c * yk + e, b * xk + d * yk + f);
        }
      }
      inPath += t - s;
      work += t - s;
      if (inPath > 6000) {
        p.endStroke();
        open = false;
        inPath = 0;
      }
      if (work > 20000) {
        if (open) {
          p.endStroke();
          open = false;
          inPath = 0;
        }
        work = 0;
        yield;
      }
    }
    if (open) p.endStroke();
  }

  // 3) Textos
  let greekOpen = false;
  let greekColor = -2;
  for (const t of space.texts) {
    if (!vis(t.layer)) continue;
    const ta = a * t.a + c * t.b, tb = b * t.a + d * t.b;
    const tc = a * t.c + c * t.d, td = b * t.c + d * t.d;
    const tx = a * t.x + c * t.y + e, ty = b * t.x + d * t.y + f;
    const hDev = Math.hypot(tc, td);
    if (hDev < o.textSkip) continue;
    const wx = ta * t.w, wy = tb * t.w;
    const minx = Math.min(tx, tx + wx, tx + tc, tx + wx + tc);
    const maxx = Math.max(tx, tx + wx, tx + tc, tx + wx + tc);
    const miny = Math.min(ty, ty + wy, ty + td, ty + wy + td);
    const maxy = Math.max(ty, ty + wy, ty + td, ty + wy + td);
    if (maxx < cx0 || minx > cx1 || maxy < cy0 || miny > cy1) continue;
    const color = mapColor(t.color, o);
    if (hDev < o.textGreek) {
      // Texto ilegible por tamaño: una raya a media altura da la misma impresión
      if (!greekOpen || greekColor !== color) {
        if (greekOpen) p.endStroke();
        p.beginStroke(color, Math.max(hDev * 0.5, o.minWidth), null);
        greekOpen = true;
        greekColor = color;
      }
      p.moveTo(tx + tc * 0.4, ty + td * 0.4);
      p.lineTo(tx + wx + tc * 0.4, ty + wy + td * 0.4);
    } else {
      if (greekOpen) {
        p.endStroke();
        greekOpen = false;
      }
      p.text(t.text, ta, tb, tc, td, tx, ty, color, !!t.bold, !!t.italic);
    }
    if (++work > 400) {
      if (greekOpen) {
        p.endStroke();
        greekOpen = false;
      }
      work = 0;
      yield;
    }
  }
  if (greekOpen) p.endStroke();
}
