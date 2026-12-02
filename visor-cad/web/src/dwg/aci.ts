// Paleta ACI (AutoCAD Color Index) generada con la regla estándar.

const table = new Int32Array(257);

(function build() {
  const base = [0x000000, 0xff0000, 0xffff00, 0x00ff00, 0x00ffff, 0x0000ff, 0xff00ff, 0xffffff, 0x414141, 0x808080];
  for (let i = 0; i < 10; i++) table[i] = base[i];
  const values = [255, 204, 153, 127, 76];
  for (let hue = 0; hue < 24; hue++) {
    // Color pleno (saturación y valor 1) para el tono hue·15°
    const h = (hue * 15) / 60;
    const sector = Math.floor(h);
    const frac = h - sector;
    const up = frac;
    const down = 1 - frac;
    let r = 0, g = 0, b = 0;
    switch (sector) {
      case 0: r = 1; g = up; break;
      case 1: r = down; g = 1; break;
      case 2: g = 1; b = up; break;
      case 3: g = down; b = 1; break;
      case 4: r = up; b = 1; break;
      default: r = 1; b = down;
    }
    for (let j = 0; j < 10; j++) {
      const v = values[j >> 1];
      let rr = Math.floor(r * v), gg = Math.floor(g * v), bb = Math.floor(b * v);
      if (j & 1) {
        rr = Math.floor((rr + v) / 2);
        gg = Math.floor((gg + v) / 2);
        bb = Math.floor((bb + v) / 2);
      }
      table[10 + hue * 10 + j] = (rr << 16) | (gg << 8) | bb;
    }
  }
  const grays = [51, 91, 132, 173, 214, 255];
  for (let i = 0; i < 6; i++) table[250 + i] = (grays[i] << 16) | (grays[i] << 8) | grays[i];
  table[256] = 0xffffff;
})();

/** Color "de primer plano": blanco sobre fondo oscuro, negro sobre papel. */
export const FG = -1;

/** Devuelve 0xRRGGBB o FG para el índice 7 (blanco/negro según el fondo). */
export function aciToRgb(index: number): number {
  if (index === 7 || index < 1 || index > 255) return FG;
  return table[index];
}

/** Anchos de línea DWG (índice → centésimas de mm). 29=PorCapa, 30=PorBloque, 31=Predeterminado. */
const LW = [0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50, 53, 60, 70, 80, 90, 100, 106, 120, 140, 158, 200, 211];
export const LW_BYLAYER = 29;
export const LW_BYBLOCK = 30;
export const LW_DEFAULT = 31;
/** mm para un índice de grosor explícito; -1 si es el predeterminado. */
export function lineweightMm(index: number | undefined): number {
  if (index == null || index < 0 || index >= LW.length) return -1;
  return LW[index] / 100;
}
