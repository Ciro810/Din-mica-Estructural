// Carga de un IFC con web-ifc: fusiona la geometría por clase, calcula aristas vivas
// y extrae propiedades. No depende del DOM (corre en un Web Worker o en Node).
import type { IfcAPI } from 'web-ifc';
import type { IfcElementProps, IfcGroup, IfcLoadResult, IfcPropertyGroup, IfcStorey } from './model';

/* eslint-disable @typescript-eslint/no-explicit-any */
const IFCPROJECT = 103090709;
const IFCBUILDINGSTOREY = 3124254112;
const IFCSIUNIT = 448429030;
const IFCCONVERSIONBASEDUNIT = 2889183280;

/** Coseno del ángulo entre caras a partir del cual una arista se considera viva (~38°). */
const EDGE_COS = 0.788;
const MAX_EDGE_TRIANGLES = 80_000;
const MAX_EDGE_CACHE_FLOATS = 12_000_000;

class Grow<T extends Float32Array | Int8Array | Uint8Array | Uint32Array> {
  n = 0;
  constructor(public buf: T, private make: (n: number) => T) {}
  ensure(extra: number) {
    const need = this.n + extra;
    if (need <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < need) cap *= 2;
    const nb = this.make(cap);
    nb.set(this.buf.subarray(0, this.n) as never);
    this.buf = nb;
  }
  done(): T {
    return this.buf.slice(0, this.n) as T;
  }
}

interface Acc {
  type: number;
  transparent: boolean;
  pos: Grow<Float32Array>;
  nrm: Grow<Int8Array>;
  col: Grow<Uint8Array>;
  idx: Grow<Uint32Array>;
  ranges: number[];
  edges: Grow<Float32Array>;
  elements: number;
  lastId: number;
}

const newAcc = (type: number, transparent: boolean): Acc => ({
  type,
  transparent,
  pos: new Grow(new Float32Array(3 * 4096), (n) => new Float32Array(n)),
  nrm: new Grow(new Int8Array(3 * 4096), (n) => new Int8Array(n)),
  col: new Grow(new Uint8Array(4 * 4096), (n) => new Uint8Array(n)),
  idx: new Grow(new Uint32Array(3 * 4096), (n) => new Uint32Array(n)),
  ranges: [],
  edges: new Grow(new Float32Array(6 * 1024), (n) => new Float32Array(n)),
  elements: 0,
  lastId: -1
});

/** Aristas vivas de una malla (vértices intercalados posición+normal, 6 floats). */
function sharpEdges(verts: Float32Array, idx: Uint32Array): Float32Array {
  const nv = verts.length / 6;
  const nt = idx.length / 3;
  if (nt === 0 || nt > MAX_EDGE_TRIANGLES) return new Float32Array(0);
  // Suelda vértices coincidentes (las caras planas duplican vértices)
  const weld = new Uint32Array(nv);
  const map = new Map<string, number>();
  for (let i = 0; i < nv; i++) {
    const k = Math.round(verts[i * 6] * 1e4) + ',' + Math.round(verts[i * 6 + 1] * 1e4) + ',' + Math.round(verts[i * 6 + 2] * 1e4);
    let id = map.get(k);
    if (id === undefined) {
      id = i;
      map.set(k, id);
    }
    weld[i] = id;
  }
  const fn = new Float32Array(nt * 3);
  for (let t = 0; t < nt; t++) {
    const a = idx[t * 3] * 6, b = idx[t * 3 + 1] * 6, c = idx[t * 3 + 2] * 6;
    const ux = verts[b] - verts[a], uy = verts[b + 1] - verts[a + 1], uz = verts[b + 2] - verts[a + 2];
    const vx = verts[c] - verts[a], vy = verts[c + 1] - verts[a + 1], vz = verts[c + 2] - verts[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l;
    ny /= l;
    nz /= l;
    fn[t * 3] = nx;
    fn[t * 3 + 1] = ny;
    fn[t * 3 + 2] = nz;
  }
  // arista → [cara, estado]; estado: 0 una cara, 1 viva, 2 suave
  const edges = new Map<number, number>();
  const state = new Map<number, number>();
  for (let t = 0; t < nt; t++) {
    for (let e = 0; e < 3; e++) {
      const a = weld[idx[t * 3 + e]];
      const b = weld[idx[t * 3 + ((e + 1) % 3)]];
      if (a === b) continue;
      const key = a < b ? a * nv + b : b * nv + a;
      const other = edges.get(key);
      if (other === undefined) {
        edges.set(key, t);
        state.set(key, 0);
      } else {
        const dot = fn[t * 3] * fn[other * 3] + fn[t * 3 + 1] * fn[other * 3 + 1] + fn[t * 3 + 2] * fn[other * 3 + 2];
        const prev = state.get(key)!;
        // Más de dos caras en una arista: se conserva si alguna pareja forma ángulo
        state.set(key, dot < EDGE_COS || prev === 1 ? 1 : 2);
      }
    }
  }
  const out: number[] = [];
  for (const [key, st] of state) {
    if (st === 2) continue;
    const a = Math.floor(key / nv) * 6;
    const b = (key % nv) * 6;
    out.push(verts[a], verts[a + 1], verts[a + 2], verts[b], verts[b + 1], verts[b + 2]);
  }
  return Float32Array.from(out);
}

function lengthUnitFactor(api: IfcAPI, modelID: number): number {
  try {
    const ids = api.GetLineIDsWithType(modelID, IFCSIUNIT);
    for (let i = 0; i < ids.size(); i++) {
      const u = api.GetLine(modelID, ids.get(i));
      if (u?.UnitType?.value !== 'LENGTHUNIT') continue;
      const prefix = u.Prefix?.value;
      if (prefix === 'MILLI') return 0.001;
      if (prefix === 'CENTI') return 0.01;
      if (prefix === 'DECI') return 0.1;
      if (prefix === 'KILO') return 1000;
      if (!prefix) {
        // Puede haber una unidad imperial definida por conversión
        const conv = api.GetLineIDsWithType(modelID, IFCCONVERSIONBASEDUNIT);
        for (let j = 0; j < conv.size(); j++) {
          const c = api.GetLine(modelID, conv.get(j));
          if (c?.UnitType?.value !== 'LENGTHUNIT') continue;
          const name = String(c.Name?.value || '').toUpperCase();
          if (name.includes('FOOT') || name.includes('FEET')) return 0.3048;
          if (name.includes('INCH')) return 0.0254;
        }
        return 1;
      }
    }
  } catch {
    /* unidades no legibles: se asumen metros */
  }
  return 1;
}

export type IfcProgress = (stage: string, fraction?: number) => void;

export function loadIfc(api: IfcAPI, data: Uint8Array, progress?: IfcProgress): { modelID: number; result: IfcLoadResult } {
  progress?.('Leyendo IFC…');
  const modelID = api.OpenModel(data, { COORDINATE_TO_ORIGIN: true, CIRCLE_SEGMENTS: 12 });
  if (modelID < 0) throw new Error('No se pudo abrir el archivo IFC.');

  const groups = new Map<string, Acc>();
  const edgeCache = new Map<number, Float32Array>();
  let edgeCacheFloats = 0;
  let triangles = 0;
  let elements = 0;
  let minx = Infinity, miny = Infinity, minz = Infinity, maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;
  let lastReport = 0;

  progress?.('Generando geometría…', 0);
  api.StreamAllMeshes(modelID, (mesh, index, total) => {
    const expressID = mesh.expressID;
    let type = 0;
    try {
      type = api.GetLineType(modelID, expressID) | 0;
    } catch {
      type = 0;
    }
    const geoms = mesh.geometries;
    let counted = false;
    for (let g = 0; g < geoms.size(); g++) {
      const pg = geoms.get(g);
      if (pg.geomType !== undefined && pg.geomType !== 0) continue; // sólo triángulos
      const geom = api.GetGeometry(modelID, pg.geometryExpressID);
      const verts = api.GetVertexArray(geom.GetVertexData(), geom.GetVertexDataSize());
      const idx = api.GetIndexArray(geom.GetIndexData(), geom.GetIndexDataSize());
      const nv = verts.length / 6;
      if (nv === 0 || idx.length === 0) {
        geom.delete();
        continue;
      }
      const transparent = pg.color.w < 0.99;
      const key = type + (transparent ? 't' : 'o');
      let acc = groups.get(key);
      if (!acc) {
        acc = newAcc(type, transparent);
        groups.set(key, acc);
      }
      const m = pg.flatTransformation;
      const base = acc.pos.n / 3;
      acc.pos.ensure(nv * 3);
      acc.nrm.ensure(nv * 3);
      acc.col.ensure(nv * 4);
      const pos = acc.pos.buf, nrm = acc.nrm.buf, col = acc.col.buf;
      const r = Math.round(Math.min(1, Math.max(0, pg.color.x)) * 255);
      const gg = Math.round(Math.min(1, Math.max(0, pg.color.y)) * 255);
      const b = Math.round(Math.min(1, Math.max(0, pg.color.z)) * 255);
      const a = Math.round(Math.min(1, Math.max(0, pg.color.w)) * 255);
      let po = acc.pos.n, co = acc.col.n;
      for (let i = 0; i < nv; i++) {
        const x = verts[i * 6], y = verts[i * 6 + 1], z = verts[i * 6 + 2];
        const nx = verts[i * 6 + 3], ny = verts[i * 6 + 4], nz = verts[i * 6 + 5];
        const X = m[0] * x + m[4] * y + m[8] * z + m[12];
        const Y = m[1] * x + m[5] * y + m[9] * z + m[13];
        const Z = m[2] * x + m[6] * y + m[10] * z + m[14];
        let NX = m[0] * nx + m[4] * ny + m[8] * nz;
        let NY = m[1] * nx + m[5] * ny + m[9] * nz;
        let NZ = m[2] * nx + m[6] * ny + m[10] * nz;
        const nl = Math.hypot(NX, NY, NZ) || 1;
        NX /= nl;
        NY /= nl;
        NZ /= nl;
        pos[po] = X;
        pos[po + 1] = Y;
        pos[po + 2] = Z;
        nrm[po] = Math.round(NX * 127);
        nrm[po + 1] = Math.round(NY * 127);
        nrm[po + 2] = Math.round(NZ * 127);
        po += 3;
        col[co] = r;
        col[co + 1] = gg;
        col[co + 2] = b;
        col[co + 3] = a;
        co += 4;
        if (X < minx) minx = X;
        if (X > maxx) maxx = X;
        if (Y < miny) miny = Y;
        if (Y > maxy) maxy = Y;
        if (Z < minz) minz = Z;
        if (Z > maxz) maxz = Z;
      }
      acc.pos.n = po;
      acc.nrm.n = po;
      acc.col.n = co;

      const start = acc.idx.n;
      acc.idx.ensure(idx.length);
      const ib = acc.idx.buf;
      for (let i = 0; i < idx.length; i++) ib[start + i] = idx[i] + base;
      acc.idx.n = start + idx.length;
      triangles += idx.length / 3;
      // Rangos por elemento: se amplía el último si es el mismo expressID
      const rl = acc.ranges.length;
      if (acc.lastId === expressID && rl >= 3 && acc.ranges[rl - 3] + acc.ranges[rl - 2] === start) acc.ranges[rl - 2] += idx.length;
      else {
        acc.ranges.push(start, idx.length, expressID);
        if (acc.lastId !== expressID) acc.elements++;
        acc.lastId = expressID;
      }

      // Aristas (se calculan una vez por geometría y se reutilizan en cada colocación)
      if (!transparent) {
        let le = edgeCache.get(pg.geometryExpressID);
        if (!le) {
          le = sharpEdges(verts, idx);
          if (edgeCacheFloats + le.length < MAX_EDGE_CACHE_FLOATS) {
            edgeCache.set(pg.geometryExpressID, le);
            edgeCacheFloats += le.length;
          }
        }
        if (le.length) {
          acc.edges.ensure(le.length);
          const eb = acc.edges.buf;
          let eo = acc.edges.n;
          for (let i = 0; i < le.length; i += 3) {
            const x = le[i], y = le[i + 1], z = le[i + 2];
            eb[eo++] = m[0] * x + m[4] * y + m[8] * z + m[12];
            eb[eo++] = m[1] * x + m[5] * y + m[9] * z + m[13];
            eb[eo++] = m[2] * x + m[6] * y + m[10] * z + m[14];
          }
          acc.edges.n = eo;
        }
      }
      geom.delete();
      counted = true;
    }
    if (counted) elements++;
    if (total > 0 && index - lastReport >= Math.max(20, total / 50)) {
      lastReport = index;
      progress?.('Generando geometría…', index / total);
    }
  });

  if (triangles === 0) {
    api.CloseModel(modelID);
    throw new Error('El archivo IFC no contiene geometría 3D que se pueda mostrar.');
  }

  progress?.('Preparando modelo…');
  const outGroups: IfcGroup[] = [];
  for (const acc of groups.values()) {
    if (acc.idx.n === 0) continue;
    let typeName = '';
    try {
      typeName = api.GetNameFromTypeCode(acc.type) || '';
    } catch {
      typeName = '';
    }
    outGroups.push({
      type: acc.type,
      typeName: typeName || 'IFC',
      transparent: acc.transparent,
      positions: acc.pos.done(),
      normals: acc.nrm.done(),
      colors: acc.col.done(),
      indices: acc.idx.done(),
      ranges: Uint32Array.from(acc.ranges),
      edges: acc.edges.done(),
      elementCount: acc.elements
    });
  }
  outGroups.sort((p, q) => p.typeName.localeCompare(q.typeName) || Number(p.transparent) - Number(q.transparent));

  // Datos generales
  let project = '';
  try {
    const ids = api.GetLineIDsWithType(modelID, IFCPROJECT);
    if (ids.size() > 0) {
      const p = api.GetLine(modelID, ids.get(0));
      project = String(p?.LongName?.value || p?.Name?.value || '');
    }
  } catch {
    project = '';
  }
  const storeys: IfcStorey[] = [];
  try {
    const unit = lengthUnitFactor(api, modelID);
    const coord = api.GetCoordinationMatrix(modelID);
    const shiftY = coord && coord.length >= 14 ? coord[13] : 0;
    const ids = api.GetLineIDsWithType(modelID, IFCBUILDINGSTOREY);
    for (let i = 0; i < ids.size(); i++) {
      const s = api.GetLine(modelID, ids.get(i));
      const elev = Number(s?.Elevation?.value);
      if (!isFinite(elev)) continue;
      storeys.push({ name: String(s?.Name?.value || s?.LongName?.value || `Nivel ${i + 1}`), elevation: elev * unit, y: elev * unit + shiftY });
    }
    storeys.sort((p, q) => p.y - q.y);
  } catch {
    /* sin niveles */
  }
  let schema = '';
  try {
    schema = api.GetModelSchema(modelID) || '';
  } catch {
    schema = '';
  }

  return {
    modelID,
    result: {
      groups: outGroups,
      info: { schema, project, storeys, elementCount: elements, triangleCount: triangles, bbox: [minx, miny, minz, maxx, maxy, maxz] }
    }
  };
}

export function ifcTransferables(r: IfcLoadResult): ArrayBuffer[] {
  const out: ArrayBuffer[] = [];
  for (const g of r.groups) out.push(g.positions.buffer as ArrayBuffer, g.normals.buffer as ArrayBuffer, g.colors.buffer as ArrayBuffer, g.indices.buffer as ArrayBuffer, g.ranges.buffer as ArrayBuffer, g.edges.buffer as ArrayBuffer);
  return out;
}

// ───────────────────────── propiedades ─────────────────────────

function fmtValue(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'object') {
    const o = v as { value?: unknown };
    if ('value' in o) return fmtValue(o.value);
    return '';
  }
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return String(v);
    return String(Math.round(v * 1e4) / 1e4);
  }
  if (typeof v === 'boolean') return v ? 'Sí' : 'No';
  const s = String(v);
  if (s === 'T' || s === '.T.') return 'Sí';
  if (s === 'F' || s === '.F.') return 'No';
  return decodeIfcString(s);
}

/** Decodifica los escapes \X\hh y \X2\hhhh…\X0\ de las cadenas STEP. */
export function decodeIfcString(s: string): string {
  if (s.indexOf('\\') < 0) return s;
  return s
    .replace(/\\X2\\([0-9A-Fa-f]+)\\X0\\/g, (_m, hex: string) => {
      let out = '';
      for (let i = 0; i + 3 < hex.length; i += 4) out += String.fromCharCode(parseInt(hex.substr(i, 4), 16));
      return out;
    })
    .replace(/\\X\\([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\S\\(.)/g, (_m, ch: string) => String.fromCharCode(ch.charCodeAt(0) + 128));
}

const QUANTITY_KEYS = ['LengthValue', 'AreaValue', 'VolumeValue', 'WeightValue', 'CountValue', 'TimeValue'];

export async function elementProps(api: IfcAPI, modelID: number, expressID: number): Promise<IfcElementProps> {
  const line = api.GetLine(modelID, expressID);
  let typeName = '';
  try {
    typeName = api.GetNameFromTypeCode(api.GetLineType(modelID, expressID));
  } catch {
    typeName = '';
  }
  const groups: IfcPropertyGroup[] = [];
  const basic: { name: string; value: string }[] = [];
  const add = (name: string, v: unknown) => {
    const s = fmtValue(v);
    if (s && s !== '$') basic.push({ name, value: s });
  };
  add('Nombre', line?.Name);
  add('Descripción', line?.Description);
  add('Tipo de objeto', line?.ObjectType);
  add('Tipo predefinido', line?.PredefinedType);
  add('Etiqueta', line?.Tag);
  add('GlobalId', line?.GlobalId);
  basic.push({ name: 'ID STEP', value: '#' + expressID });
  groups.push({ name: 'Identificación', props: basic });

  const addPset = (ps: any, suffix: string) => {
    const props: { name: string; value: string }[] = [];
    for (const p of ps?.HasProperties || []) {
      const name = fmtValue(p?.Name);
      if (!name) continue;
      let value = '';
      if (p.NominalValue !== undefined) value = fmtValue(p.NominalValue);
      else if (Array.isArray(p.EnumerationValues)) value = p.EnumerationValues.map(fmtValue).join(', ');
      else if (Array.isArray(p.ListValues)) value = p.ListValues.map(fmtValue).join(', ');
      else if (p.LowerBoundValue !== undefined || p.UpperBoundValue !== undefined) value = `${fmtValue(p.LowerBoundValue)} – ${fmtValue(p.UpperBoundValue)}`;
      props.push({ name, value });
    }
    for (const q of ps?.Quantities || []) {
      const name = fmtValue(q?.Name);
      if (!name) continue;
      let value = '';
      for (const k of QUANTITY_KEYS) if (q[k] !== undefined) value = fmtValue(q[k]);
      props.push({ name, value });
    }
    if (props.length) groups.push({ name: (fmtValue(ps?.Name) || 'Propiedades') + suffix, props });
  };

  try {
    // Conjuntos asignados al propio elemento
    for (const ps of (await api.properties.getPropertySets(modelID, expressID, true, false)) || []) addPset(ps, '');
  } catch {
    /* sin conjuntos de propiedades */
  }
  try {
    // Conjuntos heredados del tipo (IfcWallType, IfcColumnType…)
    for (const t of (await api.properties.getTypeProperties(modelID, expressID, true)) || []) {
      for (const ps of t?.HasPropertySets || []) addPset(ps, ' (tipo)');
    }
  } catch {
    /* sin tipo asociado */
  }

  try {
    const mats = await api.properties.getMaterialsProperties(modelID, expressID, true, true);
    const names = new Set<string>();
    const walk = (o: unknown, depth: number) => {
      if (!o || typeof o !== 'object' || depth > 6) return;
      if (Array.isArray(o)) {
        for (const it of o) walk(it, depth + 1);
        return;
      }
      const rec = o as Record<string, unknown>;
      const t = rec.type;
      const nm = fmtValue(rec.Name);
      if (nm && typeof t === 'number') {
        let tn = '';
        try {
          tn = api.GetNameFromTypeCode(t);
        } catch {
          tn = '';
        }
        if (tn === 'IFCMATERIAL') names.add(nm);
      }
      for (const k of ['Material', 'Materials', 'MaterialLayers', 'ForLayerSet', 'MaterialConstituents', 'MaterialProfiles', 'ForProfileSet']) walk(rec[k], depth + 1);
    };
    walk(mats, 0);
    if (names.size) groups.push({ name: 'Materiales', props: [...names].map((n, i) => ({ name: `Material ${i + 1}`, value: n })) });
  } catch {
    /* sin materiales */
  }

  return { expressID, type: typeName, name: fmtValue(line?.Name), groups };
}
