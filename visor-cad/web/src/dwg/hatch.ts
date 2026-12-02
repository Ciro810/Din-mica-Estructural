// Generación de las líneas de un sombreado (HATCH) con patrón.

export interface HatchLineDef {
  angle: number;
  baseX: number;
  baseY: number;
  offX: number;
  offY: number;
  dashes: number[];
}

/**
 * Recorta las familias de líneas del patrón contra los contornos (regla par-impar).
 * `loops` son polígonos planos [x,y,...] ya cerrados implícitamente.
 * Devuelve segmentos planos [x0,y0,x1,y1,...] o null si el patrón es demasiado
 * denso para dibujarlo (el llamador usa entonces un relleno tenue).
 */
export function hatchPatternSegments(loops: number[][], defs: HatchLineDef[], maxSegments: number): number[] | null {
  const out: number[] = [];
  let budget = maxSegments;

  for (const def of defs) {
    const dx = Math.cos(def.angle);
    const dy = Math.sin(def.angle);
    const nx = -dy;
    const ny = dx;
    const spacing = def.offX * nx + def.offY * ny;
    if (Math.abs(spacing) < 1e-9) continue;

    // Rango de líneas que cruzan los contornos
    let tmin = Infinity;
    let tmax = -Infinity;
    for (const loop of loops) {
      for (let i = 0; i + 1 < loop.length; i += 2) {
        const t = ((loop[i] - def.baseX) * nx + (loop[i + 1] - def.baseY) * ny) / spacing;
        if (t < tmin) tmin = t;
        if (t > tmax) tmax = t;
      }
    }
    if (!isFinite(tmin) || !isFinite(tmax)) continue;
    const k0 = Math.ceil(tmin - 1e-9);
    const k1 = Math.floor(tmax + 1e-9);
    const count = k1 - k0 + 1;
    if (count <= 0) continue;
    if (count > budget) return null;

    // Cruces por línea: cada arista se reparte en las líneas que atraviesa
    const hits: number[][] = new Array(count);
    for (const loop of loops) {
      const m = loop.length;
      if (m < 6) continue;
      for (let i = 0; i < m; i += 2) {
        const ax = loop[i], ay = loop[i + 1];
        const j = (i + 2) % m;
        const bx = loop[j], by = loop[j + 1];
        const ta = ((ax - def.baseX) * nx + (ay - def.baseY) * ny) / spacing;
        const tb = ((bx - def.baseX) * nx + (by - def.baseY) * ny) / spacing;
        if (ta === tb) continue;
        const lo = Math.min(ta, tb);
        const hi = Math.max(ta, tb);
        // Convención semiabierta [lo, hi) para no contar dos veces un vértice
        const ka = Math.ceil(lo);
        const kb = Math.ceil(hi) - 1;
        for (let k = ka; k <= kb; k++) {
          const idx = k - k0;
          if (idx < 0 || idx >= count) continue;
          const f = (k - ta) / (tb - ta);
          const px = ax + (bx - ax) * f;
          const py = ay + (by - ay) * f;
          // Parámetro a lo largo de la línea, medido desde su punto base
          const ox = def.baseX + k * def.offX;
          const oy = def.baseY + k * def.offY;
          const u = (px - ox) * dx + (py - oy) * dy;
          (hits[idx] || (hits[idx] = [])).push(u);
        }
      }
    }

    const period = def.dashes.reduce((s, v) => s + Math.abs(v), 0);
    const dashed = def.dashes.length > 0 && period > 1e-9;

    for (let idx = 0; idx < count; idx++) {
      const h = hits[idx];
      if (!h || h.length < 2) continue;
      h.sort((p, q) => p - q);
      const k = idx + k0;
      const ox = def.baseX + k * def.offX;
      const oy = def.baseY + k * def.offY;
      for (let s = 0; s + 1 < h.length; s += 2) {
        const u0 = h[s];
        const u1 = h[s + 1];
        if (u1 - u0 < 1e-9) continue;
        if (!dashed) {
          out.push(ox + u0 * dx, oy + u0 * dy, ox + u1 * dx, oy + u1 * dy);
          if (--budget < 0) return null;
          continue;
        }
        const reps = (u1 - u0) / period;
        if (reps * def.dashes.length > budget) return null;
        let u = Math.floor(u0 / period) * period;
        while (u < u1) {
          for (const dl of def.dashes) {
            const len = Math.abs(dl);
            if (dl >= 0) {
              const a = Math.max(u, u0);
              const b = Math.min(u + len, u1);
              if (b > a || (len === 0 && u >= u0 && u <= u1)) {
                out.push(ox + a * dx, oy + a * dy, ox + Math.max(a, b) * dx, oy + Math.max(a, b) * dy);
                if (--budget < 0) return null;
              }
            }
            u += len;
            if (u >= u1) break;
          }
        }
      }
    }
  }
  return out;
}
