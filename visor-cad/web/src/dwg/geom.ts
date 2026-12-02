// Utilidades geométricas 2D para el constructor de escena DWG.

/** Matriz afín 2D: x' = a·x + c·y + e ; y' = b·x + d·y + f */
export type Mat = [number, number, number, number, number, number];

export const IDENT: Mat = [1, 0, 0, 1, 0, 0];

/** Composición m∘n (primero se aplica n, después m). */
export function mul(m: Mat, n: Mat): Mat {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5]
  ];
}

export const translate = (x: number, y: number): Mat => [1, 0, 0, 1, x, y];
export const scale = (sx: number, sy: number): Mat => [sx, 0, 0, sy, 0, 0];
export function rotate(a: number): Mat {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [c, s, -s, c, 0, 0];
}

/** Factor de escala medio de la matriz (raíz del determinante en valor absoluto). */
export const matScale = (m: Mat): number => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));

export interface P3 {
  x: number;
  y: number;
  z?: number;
}

/**
 * Matriz 2D del sistema OCS→WCS ("arbitrary axis algorithm" de AutoCAD) proyectada
 * en planta. Devuelve null cuando la extrusión es la normal +Z (caso habitual).
 */
export function ocsMat(ext: P3 | undefined | null): Mat | null {
  if (!ext) return null;
  let nx = ext.x || 0;
  let ny = ext.y || 0;
  let nz = ext.z ?? 0;
  const len = Math.hypot(nx, ny, nz);
  if (len < 1e-12) return null;
  nx /= len;
  ny /= len;
  nz /= len;
  if (nz > 0.999999) return null;
  let ax: number, ay: number, az: number;
  if (Math.abs(nx) < 1 / 64 && Math.abs(ny) < 1 / 64) {
    // Ax = Wy × N
    ax = nz;
    ay = 0;
    az = -nx;
  } else {
    // Ax = Wz × N
    ax = -ny;
    ay = nx;
    az = 0;
  }
  const al = Math.hypot(ax, ay, az) || 1;
  ax /= al;
  ay /= al;
  az /= al;
  // Ay = N × Ax
  const bx = ny * az - nz * ay;
  const by = nz * ax - nx * az;
  return [ax, ay, bx, by, 0, 0];
}

/**
 * Añade a `out` un arco elíptico como curvas de Bézier cúbicas.
 * P(t) = c + u·cos t + v·sin t, desde t0 con barrido `sweep` (con signo).
 * Si `withStart` es true se escribe primero el punto inicial.
 * Formato: [x0,y0,  c1x,c1y,c2x,c2y,x,y, ...]
 */
export function pushArc(
  out: number[],
  cx: number,
  cy: number,
  ux: number,
  uy: number,
  vx: number,
  vy: number,
  t0: number,
  sweep: number,
  withStart: boolean
): void {
  const n = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-9));
  const dt = sweep / n;
  const k = (4 / 3) * Math.tan(dt / 4);
  let t = t0;
  let cs = Math.cos(t);
  let sn = Math.sin(t);
  let px = cx + ux * cs + vx * sn;
  let py = cy + uy * cs + vy * sn;
  if (withStart) out.push(px, py);
  for (let i = 0; i < n; i++) {
    const dx0 = -ux * sn + vx * cs;
    const dy0 = -uy * sn + vy * cs;
    t += dt;
    cs = Math.cos(t);
    sn = Math.sin(t);
    const qx = cx + ux * cs + vx * sn;
    const qy = cy + uy * cs + vy * sn;
    const dx1 = -ux * sn + vx * cs;
    const dy1 = -uy * sn + vy * cs;
    out.push(px + k * dx0, py + k * dy0, qx - k * dx1, qy - k * dy1, qx, qy);
    px = qx;
    py = qy;
  }
}

/** Datos de un arco definido por dos puntos y una curvatura "bulge" (tan(θ/4)). */
export function bulgeArc(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  bulge: number
): { cx: number; cy: number; r: number; a0: number; sweep: number } | null {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 1e-12 || Math.abs(bulge) < 1e-9) return null;
  const sweep = 4 * Math.atan(bulge);
  const h = len / 2 / Math.tan(sweep / 2);
  const cx = (x0 + x1) / 2 - (dy / len) * h;
  const cy = (y0 + y1) / 2 + (dx / len) * h;
  return { cx, cy, r: Math.hypot(x0 - cx, y0 - cy), a0: Math.atan2(y0 - cy, x0 - cx), sweep };
}

/** Segmento recto expresado como cúbica degenerada (para trazados mixtos recta/arco). */
export function pushLineAsCurve(out: number[], x0: number, y0: number, x1: number, y1: number): void {
  out.push(x0 + (x1 - x0) / 3, y0 + (y1 - y0) / 3, x0 + ((x1 - x0) * 2) / 3, y0 + ((y1 - y0) * 2) / 3, x1, y1);
}

/** Convierte un trazado de cúbicas [x0,y0, (c1,c2,p)*] en polilínea plana. */
export function flattenCurve(path: ArrayLike<number>, segs = 10): number[] {
  const out: number[] = [path[0], path[1]];
  let px = path[0];
  let py = path[1];
  for (let i = 2; i + 5 < path.length; i += 6) {
    const c1x = path[i], c1y = path[i + 1], c2x = path[i + 2], c2y = path[i + 3], qx = path[i + 4], qy = path[i + 5];
    for (let s = 1; s <= segs; s++) {
      const t = s / segs;
      const mt = 1 - t;
      const a = mt * mt * mt, b = 3 * mt * mt * t, c = 3 * mt * t * t, d = t * t * t;
      out.push(a * px + b * c1x + c * c2x + d * qx, a * py + b * c1y + c * c2y + d * qy);
    }
    px = qx;
    py = qy;
  }
  return out;
}

/** Spline de Catmull-Rom por puntos de ajuste → trazado de cúbicas. */
export function fitPointsToCurve(pts: number[], closed: boolean): number[] {
  const n = pts.length / 2;
  if (n < 2) return pts.slice();
  if (n === 2) {
    const o = [pts[0], pts[1]];
    pushLineAsCurve(o, pts[0], pts[1], pts[2], pts[3]);
    return o;
  }
  const get = (i: number): [number, number] => {
    if (closed) i = ((i % n) + n) % n;
    else i = Math.max(0, Math.min(n - 1, i));
    return [pts[i * 2], pts[i * 2 + 1]];
  };
  const out = [pts[0], pts[1]];
  const last = closed ? n : n - 1;
  for (let i = 0; i < last; i++) {
    const [p0x, p0y] = get(i - 1);
    const [p1x, p1y] = get(i);
    const [p2x, p2y] = get(i + 1);
    const [p3x, p3y] = get(i + 2);
    out.push(p1x + (p2x - p0x) / 6, p1y + (p2y - p0y) / 6, p2x - (p3x - p1x) / 6, p2y - (p3y - p1y) / 6, p2x, p2y);
  }
  return out;
}

/**
 * Evalúa una NURBS (de Boor) y devuelve una polilínea plana.
 * ctrl: puntos de control planos [x,y,...]; weights opcional.
 */
export function sampleNurbs(degree: number, knots: number[], ctrl: number[], weights?: number[] | null, perSpan = 8): number[] {
  const n = ctrl.length / 2;
  const p = Math.max(1, Math.min(degree | 0, n - 1));
  if (n < 2) return ctrl.slice();
  let U = knots;
  if (!U || U.length !== n + p + 1) {
    // Nudos uniformes "clamped" si faltan o no cuadran
    U = [];
    for (let i = 0; i <= n + p; i++) U.push(i <= p ? 0 : i >= n ? n - p : i - p);
  }
  const hasW = !!weights && weights.length === n && weights.some((w) => w !== 1 && w > 0);
  const dx = new Float64Array(p + 1);
  const dy = new Float64Array(p + 1);
  const dw = new Float64Array(p + 1);
  const out: number[] = [];
  const evalAt = (k: number, u: number) => {
    for (let j = 0; j <= p; j++) {
      const idx = k - p + j;
      const w = hasW ? weights![idx] : 1;
      dx[j] = ctrl[idx * 2] * w;
      dy[j] = ctrl[idx * 2 + 1] * w;
      dw[j] = w;
    }
    for (let r = 1; r <= p; r++) {
      for (let j = p; j >= r; j--) {
        const i = k - p + j;
        const den = U[i + p - r + 1] - U[i];
        const a = den > 1e-14 ? (u - U[i]) / den : 0;
        dx[j] = (1 - a) * dx[j - 1] + a * dx[j];
        dy[j] = (1 - a) * dy[j - 1] + a * dy[j];
        dw[j] = (1 - a) * dw[j - 1] + a * dw[j];
      }
    }
    const w = dw[p] || 1;
    out.push(dx[p] / w, dy[p] / w);
  };
  let first = true;
  for (let k = p; k < n; k++) {
    const u0 = U[k];
    const u1 = U[k + 1];
    if (!(u1 - u0 > 1e-14)) continue;
    for (let s = first ? 0 : 1; s <= perSpan; s++) {
      const u = s === perSpan ? u1 - (u1 - u0) * 1e-9 : u0 + ((u1 - u0) * s) / perSpan;
      evalAt(k, u);
    }
    first = false;
  }
  if (out.length < 4) return ctrl.slice();
  return out;
}

/** Aplica la matriz a un arreglo plano de coordenadas (in situ). */
export function applyMat(m: Mat, pts: number[]): number[] {
  if (m === IDENT) return pts;
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const x = pts[i];
    const y = pts[i + 1];
    pts[i] = m[0] * x + m[2] * y + m[4];
    pts[i + 1] = m[1] * x + m[3] * y + m[5];
  }
  return pts;
}
