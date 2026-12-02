// Genera src/generated/sans-metrics.ts a partir de la fuente TTF empaquetada.
// El constructor de escena DWG usa estos anchos para alinear y partir texto sin
// depender de un canvas (corre dentro de un Web Worker y también en Node).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const buf = readFileSync(join(root, 'assets/fonts/LiberationSans-Regular.ttf'));
const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

const tables = {};
const numTables = dv.getUint16(4);
for (let i = 0; i < numTables; i++) {
  const o = 12 + i * 16;
  const tag = String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
  tables[tag] = { offset: dv.getUint32(o + 8), length: dv.getUint32(o + 12) };
}

const unitsPerEm = dv.getUint16(tables.head.offset + 18);
const ascent = dv.getInt16(tables.hhea.offset + 4);
const descent = dv.getInt16(tables.hhea.offset + 6);
const numHMetrics = dv.getUint16(tables.hhea.offset + 34);
const os2 = tables['OS/2'].offset;
const capHeight = dv.getUint16(os2) >= 2 ? dv.getInt16(os2 + 88) : Math.round(unitsPerEm * 0.7);

const advance = (gid) => dv.getUint16(tables.hmtx.offset + Math.min(gid, numHMetrics - 1) * 4);

// cmap: se usa la subtabla Unicode BMP (formato 4)
const cmap = tables.cmap.offset;
const nSub = dv.getUint16(cmap + 2);
let sub = -1;
for (let i = 0; i < nSub; i++) {
  const pid = dv.getUint16(cmap + 4 + i * 8);
  const eid = dv.getUint16(cmap + 6 + i * 8);
  const off = dv.getUint32(cmap + 8 + i * 8);
  if (dv.getUint16(cmap + off) === 4 && ((pid === 3 && eid === 1) || pid === 0)) sub = cmap + off;
}
if (sub < 0) throw new Error('La fuente no tiene subtabla cmap formato 4');

const segX2 = dv.getUint16(sub + 6);
const endO = sub + 14;
const startO = endO + segX2 + 2;
const deltaO = startO + segX2;
const rangeO = deltaO + segX2;
const widths = new Map();
for (let s = 0; s < segX2; s += 2) {
  const end = dv.getUint16(endO + s);
  const start = dv.getUint16(startO + s);
  const delta = dv.getInt16(deltaO + s);
  const range = dv.getUint16(rangeO + s);
  for (let c = start; c <= end && c < 0xffff; c++) {
    let gid;
    if (range === 0) gid = (c + delta) & 0xffff;
    else {
      const g = dv.getUint16(rangeO + s + range + (c - start) * 2);
      gid = g === 0 ? 0 : (g + delta) & 0xffff;
    }
    if (gid !== 0) widths.set(c, advance(gid));
  }
}

// Se compacta como tramos [codigoInicial, anchos...]
const cps = [...widths.keys()].sort((a, b) => a - b);
const runs = [];
let cur = null;
for (const c of cps) {
  if (cur && c === cur.start + cur.w.length) cur.w.push(widths.get(c));
  else {
    cur = { start: c, w: [widths.get(c)] };
    runs.push(cur);
  }
}
const out = `// GENERADO por scripts/gen-font-metrics.mjs — no editar a mano.
// Métricas de Liberation Sans Regular (compatibles con Arial/Helvetica).
export const UNITS_PER_EM = ${unitsPerEm};
export const CAP_HEIGHT = ${capHeight};
export const ASCENT = ${ascent};
export const DESCENT = ${descent};
export const DEFAULT_ADVANCE = ${advance(0)};
/** Tramos [primerCodigo, ancho0, ancho1, ...] en unidades de fuente. */
export const WIDTH_RUNS: number[][] = ${JSON.stringify(runs.map((r) => [r.start, ...r.w]))};
`;
writeFileSync(join(root, 'src/generated/sans-metrics.ts'), out);
console.log(`sans-metrics.ts: ${cps.length} glifos, ${runs.length} tramos, capHeight=${capHeight}/${unitsPerEm}`);
