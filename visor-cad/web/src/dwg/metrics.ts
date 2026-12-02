// Anchura de texto con las métricas de la fuente empaquetada (sin canvas).
import { CAP_HEIGHT, DEFAULT_ADVANCE, UNITS_PER_EM, WIDTH_RUNS } from '../generated/sans-metrics';

/** Altura de mayúsculas respecto al tamaño de fuente (em). La altura de texto de AutoCAD es la de mayúsculas. */
export const CAP_RATIO = CAP_HEIGHT / UNITS_PER_EM;

const ascii = new Float32Array(128).fill(DEFAULT_ADVANCE / UNITS_PER_EM);
const other = new Map<number, number>();
for (const run of WIDTH_RUNS) {
  const start = run[0];
  for (let i = 1; i < run.length; i++) {
    const cp = start + i - 1;
    const w = run[i] / UNITS_PER_EM;
    if (cp < 128) ascii[cp] = w;
    else other.set(cp, w);
  }
}

/** Ancho de `s` en em (tamaño de fuente = 1). */
export function textWidthEm(s: string): number {
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 128) w += ascii[c];
    else {
      const o = other.get(c);
      // Ideogramas CJK y similares ocupan aproximadamente un em
      w += o !== undefined ? o : c >= 0x2e80 ? 1 : 0.6;
    }
  }
  return w;
}

/** Ancho de `s` medido en alturas de mayúscula (unidad local de los textos de la escena). */
export const textWidthCap = (s: string): number => textWidthEm(s) / CAP_RATIO;
