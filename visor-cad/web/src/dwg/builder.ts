// Convierte la base de datos DWG/DXF (libredwg-web) en la escena 2D que pintan el
// canvas y el exportador PDF. Aplana bloques, resuelve colores/capas/grosores y
// tesela lo imprescindible (los arcos se guardan como curvas de Bézier exactas).
import { FG, LW_BYBLOCK, LW_BYLAYER, aciToRgb, lineweightMm } from './aci';
import {
  IDENT,
  Mat,
  P3,
  applyMat,
  bulgeArc,
  fitPointsToCurve,
  flattenCurve,
  matScale,
  mul,
  ocsMat,
  pushArc,
  pushLineAsCurve,
  rotate,
  sampleNurbs,
  scale as scaleMat,
  translate
} from './geom';
import { HatchLineDef, hatchPatternSegments } from './hatch';
import { textWidthCap } from './metrics';
import { decodeTextCodes, parseMText, repairUtf8 } from './mtext';
import type { Drawing, FillBatch, SceneLayer, Space, StrokeBatch, TextItem, ViewportRef } from './scene';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Ent = any;

const TWO_PI = Math.PI * 2;
const MAX_DEPTH = 24;
/** Tope de vértices por espacio: evita agotar la memoria con matrices de bloques enormes. */
const MAX_VERTICES = 24_000_000;
const MAX_HATCH_SEGMENTS_PER_HATCH = 30_000;
const MAX_HATCH_SEGMENTS_TOTAL = 2_500_000;

class Acc {
  buf = new Float64Array(2048);
  n = 0;
  private grow(min: number) {
    let cap = this.buf.length * 2;
    while (cap < min) cap *= 2;
    const nb = new Float64Array(cap);
    nb.set(this.buf.subarray(0, this.n));
    this.buf = nb;
  }
  pushAll(a: ArrayLike<number>) {
    const need = this.n + a.length;
    if (need > this.buf.length) this.grow(need);
    this.buf.set(a as ArrayLike<number>, this.n);
    this.n = need;
  }
  done(): Float64Array {
    return this.buf.slice(0, this.n);
  }
}

interface Style {
  layer: number;
  color: number;
  lw: number;
  ww: number;
  dash: number[] | null;
  dashKey: string;
}

interface StrokeAcc {
  style: Style;
  coords: Acc;
  starts: number[];
  curved: number[];
}

interface FillAcc {
  layer: number;
  color: number;
  alpha: number;
  coords: Acc;
  rings: number[];
  polys: number[];
}

class SpaceBuilder {
  strokes = new Map<string, StrokeAcc>();
  fills = new Map<string, FillAcc>();
  texts: TextItem[] = [];
  viewports: ViewportRef[] = [];
  minx = Infinity;
  miny = Infinity;
  maxx = -Infinity;
  maxy = -Infinity;
  count = 0;
  vertices = 0;
  overflow = false;
  /** Cuando es false las primitivas no amplían la extensión (rayos y líneas infinitas). */
  trackBounds = true;

  constructor(readonly name: string, readonly isModel: boolean, private layers: SceneLayer[]) {}

  private extend(pts: ArrayLike<number>) {
    if (!this.trackBounds) return;
    for (let i = 0; i + 1 < pts.length; i += 2) {
      const x = pts[i];
      const y = pts[i + 1];
      if (x < this.minx) this.minx = x;
      if (x > this.maxx) this.maxx = x;
      if (y < this.miny) this.miny = y;
      if (y > this.maxy) this.maxy = y;
    }
  }

  private static valid(pts: ArrayLike<number>): boolean {
    for (let i = 0; i < pts.length; i++) {
      const v = pts[i];
      if (!(v > -1e15 && v < 1e15)) return false;
    }
    return true;
  }

  private strokeAcc(st: Style): StrokeAcc {
    const key = `${st.layer}|${st.color}|${st.lw}|${st.ww}|${st.dashKey}`;
    let acc = this.strokes.get(key);
    if (!acc) {
      acc = { style: st, coords: new Acc(), starts: [], curved: [] };
      this.strokes.set(key, acc);
    }
    return acc;
  }

  /** Añade un trazado (polilínea o cúbicas) ya en coordenadas del espacio. */
  stroke(st: Style, pts: ArrayLike<number>, curved: boolean) {
    if (pts.length < 4 || this.overflow || !SpaceBuilder.valid(pts)) return;
    const acc = this.strokeAcc(st);
    acc.starts.push(acc.coords.n / 2);
    acc.curved.push(curved ? 1 : 0);
    acc.coords.pushAll(pts);
    this.extend(pts);
    this.bump(st.layer, pts.length / 2);
  }

  /** Añade segmentos sueltos [x0,y0,x1,y1,...] como trazados de dos puntos. */
  segments(st: Style, segs: ArrayLike<number>) {
    if (segs.length < 4 || this.overflow || !SpaceBuilder.valid(segs)) return;
    const acc = this.strokeAcc(st);
    const base = acc.coords.n / 2;
    for (let i = 0; i + 3 < segs.length; i += 4) {
      acc.starts.push(base + i / 2);
      acc.curved.push(0);
    }
    acc.coords.pushAll(segs);
    this.extend(segs);
    this.bump(st.layer, segs.length / 2);
    this.count += segs.length / 4 - 1;
  }

  /** Añade un relleno formado por uno o más anillos (regla par-impar). */
  fill(layer: number, color: number, alpha: number, rings: ArrayLike<number>[]) {
    if (this.overflow) return;
    const key = `${layer}|${color}|${alpha}`;
    let acc = this.fills.get(key);
    if (!acc) {
      acc = { layer, color, alpha, coords: new Acc(), rings: [], polys: [] };
      this.fills.set(key, acc);
    }
    let any = false;
    const firstRing = acc.rings.length;
    for (const r of rings) {
      if (r.length < 6 || !SpaceBuilder.valid(r)) continue;
      acc.rings.push(acc.coords.n / 2);
      acc.coords.pushAll(r);
      this.extend(r);
      this.bump(layer, r.length / 2);
      this.count--;
      any = true;
    }
    if (any) {
      acc.polys.push(firstRing);
      this.count++;
    }
  }

  text(item: TextItem) {
    if (this.overflow) return;
    if (!isFinite(item.x) || !isFinite(item.y) || !isFinite(item.a + item.b + item.c + item.d)) return;
    this.texts.push(item);
    // Caja aproximada del texto para la extensión
    const w = item.w;
    this.extend([
      item.x,
      item.y,
      item.x + item.a * w,
      item.y + item.b * w,
      item.x + item.c,
      item.y + item.d,
      item.x + item.a * w + item.c,
      item.y + item.b * w + item.d
    ]);
    this.bump(item.layer, 4);
  }

  private bump(layer: number, verts: number) {
    this.count++;
    this.vertices += verts;
    const l = this.layers[layer];
    if (l) l.count++;
    if (this.vertices > MAX_VERTICES) this.overflow = true;
  }

  finish(): Space {
    const strokes: StrokeBatch[] = [];
    for (const acc of this.strokes.values()) {
      const starts = new Uint32Array(acc.starts.length + 1);
      starts.set(acc.starts);
      starts[acc.starts.length] = acc.coords.n / 2;
      strokes.push({
        layer: acc.style.layer,
        color: acc.style.color,
        lw: acc.style.lw,
        ww: acc.style.ww,
        dash: acc.style.dash,
        coords: acc.coords.done(),
        starts,
        curved: Uint8Array.from(acc.curved)
      });
    }
    const fills: FillBatch[] = [];
    for (const acc of this.fills.values()) {
      const rings = new Uint32Array(acc.rings.length + 1);
      rings.set(acc.rings);
      rings[acc.rings.length] = acc.coords.n / 2;
      const polys = new Uint32Array(acc.polys.length + 1);
      polys.set(acc.polys);
      polys[acc.polys.length] = acc.rings.length;
      fills.push({ layer: acc.layer, color: acc.color, alpha: acc.alpha, coords: acc.coords.done(), rings, polys });
    }
    const has = this.minx <= this.maxx && this.miny <= this.maxy;
    return {
      name: this.name,
      isModel: this.isModel,
      strokes,
      fills,
      texts: this.texts,
      viewports: this.viewports,
      bbox: has ? [this.minx, this.miny, this.maxx, this.maxy] : null,
      count: this.count
    };
  }
}

interface Ctx {
  m: Mat;
  /** Capa del INSERT que contiene la entidad (-1 en el nivel superior). */
  layer: number;
  /** Color/grosor/tipo de línea "PorBloque" heredados. */
  color: number;
  lw: number;
  dash: number[] | null;
  dashKey: string;
  depth: number;
}

interface LType {
  pattern: number[];
  length: number;
}

interface TextStyle {
  wf: number;
  oblique: number;
  fixedHeight: number;
  bold: boolean;
  italic: boolean;
}

/** libredwg-web a veces entrega texto de 8 bits leído como UTF-16 en DWG antiguos. */
function repairWideAscii(s: string): string {
  if (!s) return s;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const lo = c & 0xff;
    const hi = c >> 8;
    const okLo = lo >= 0x20 && lo < 0x7f;
    const okHi = hi === 0 || (hi >= 0x20 && hi < 0x7f);
    if (c < 0x2000 || !okLo || !okHi) return s;
    out += String.fromCharCode(lo) + (hi ? String.fromCharCode(hi) : '');
  }
  return out;
}

export class DrawingBuilder {
  private layers: SceneLayer[] = [];
  private layerIndex = new Map<string, number>();
  private layerLw: number[] = [];
  private layerLtype: string[] = [];
  private ltypes = new Map<string, LType>();
  private styles = new Map<string, TextStyle>();
  private dimStyles = new Map<string, any>();
  private blocksByName = new Map<string, any>();
  private blocksByHandle = new Map<string, any>();
  private layerByHandle = new Map<string, number>();
  private ltscale = 1;
  private skipped: Record<string, number> = {};
  private warnings: string[] = [];
  private hatchSegments = 0;
  private active = new Set<string>();
  /** Ventanas "generales" de cada layout (representan al propio papel, no se dibujan). */
  private overallViewports = new Set<string>();
  private rays: { st: Style; x: number; y: number; dx: number; dy: number; both: boolean }[] = [];

  constructor(private db: any) {}

  build(): Drawing {
    const db = this.db;
    const header = db.header || {};
    this.ltscale = header.LTSCALE > 0 ? header.LTSCALE : 1;

    for (const l of db.tables?.LAYER?.entries || []) {
      const idx = this.layers.length;
      const color = l.colorIndex >= 1 && l.colorIndex <= 255 ? aciToRgb(l.colorIndex) : typeof l.color === 'number' ? l.color & 0xffffff : FG;
      this.layers.push({ name: repairUtf8(String(l.name)), color, off: !!l.off, frozen: !!l.frozen, plot: l.plotFlag !== 0 && !/^defpoints$/i.test(l.name), count: 0 });
      this.layerIndex.set(String(l.name).toUpperCase(), idx);
      if (l.handle) this.layerByHandle.set(String(l.handle).toUpperCase(), idx);
      this.layerLw.push(lineweightMm(l.lineweight));
      this.layerLtype.push(l.lineType || '');
    }
    // Algunos DXF no guardan el indicador de trazado: si ninguna capa lo trae, no es fiable
    if (!(db.tables?.LAYER?.entries || []).some((l: any) => l.plotFlag)) for (const l of this.layers) l.plot = !/^defpoints$/i.test(l.name);
    if (!this.layerIndex.has('0')) this.ensureLayer('0');

    for (const lt of db.tables?.LTYPE?.entries || []) {
      const pattern: number[] = [];
      for (const el of lt.pattern || []) pattern.push(Number(el.elementLength) || 0);
      const length = pattern.reduce((s, v) => s + Math.abs(v), 0);
      if (pattern.length >= 2 && length > 0) this.ltypes.set(String(lt.name).toUpperCase(), { pattern, length });
    }
    for (const s of db.tables?.STYLE?.entries || []) {
      const font = String(s.font || '') + ' ' + String(s.extendedFont || '');
      this.styles.set(String(s.name).toUpperCase(), {
        wf: s.widthFactor > 0 ? s.widthFactor : 1,
        oblique: s.obliqueAngle || 0,
        fixedHeight: s.fixedTextHeight || 0,
        bold: /bd\.ttf|bold|black/i.test(font),
        italic: /italic|oblique|(?:arial|times|cour|calibri|verdana|georgia|trebuc)b?i\.ttf/i.test(font)
      });
    }
    for (const d of db.tables?.DIMSTYLE?.entries || []) this.dimStyles.set(String(d.name).toUpperCase(), d);
    for (const b of db.tables?.BLOCK_RECORD?.entries || []) {
      this.blocksByName.set(String(b.name).toUpperCase(), b);
      if (b.handle) this.blocksByHandle.set(String(b.handle).toUpperCase(), b);
    }

    const spaces: Space[] = [];
    const modelBlock = this.blocksByName.get('*MODEL_SPACE');
    const modelEntities: Ent[] = modelBlock?.entities?.length ? modelBlock.entities : (db.entities || []).filter((e: Ent) => !e.isInPaperSpace);
    spaces.push(this.buildSpace('Modelo', true, modelEntities));

    const layouts = [...(db.objects?.LAYOUT || [])].sort((a: any, b: any) => (a.tabOrder || 0) - (b.tabOrder || 0));
    for (const lay of layouts) if (lay.viewportId) this.overallViewports.add(String(lay.viewportId).toUpperCase());
    for (const lay of layouts) {
      const blk = this.blocksByHandle.get(String(lay.paperSpaceTableId || '').toUpperCase());
      if (!blk || blk === modelBlock || /^\*MODEL_SPACE$/i.test(blk.name)) continue;
      if (!blk.entities || blk.entities.length === 0) continue;
      const sp = this.buildSpace(repairUtf8(String(lay.layoutName || blk.name)), false, blk.entities);
      if (sp.count > 0 || sp.viewports.length > 0) spaces.push(sp);
    }

    if (Object.keys(this.skipped).length) {
      const list = Object.entries(this.skipped)
        .map(([k, v]) => `${k} (${v})`)
        .join(', ');
      this.warnings.push(`Entidades no representadas: ${list}`);
    }

    let entityCount = 0;
    for (const b of db.tables?.BLOCK_RECORD?.entries || []) entityCount += b.entities?.length || 0;

    return {
      layers: this.layers,
      spaces,
      units: Number(header.INSUNITS) || 0,
      version: String(header.ACADVER || ''),
      entityCount: entityCount || (db.entities?.length ?? 0),
      skipped: this.skipped,
      warnings: this.warnings
    };
  }

  private buildSpace(name: string, isModel: boolean, entities: Ent[]): Space {
    const sb = new SpaceBuilder(name, isModel, this.layers);
    const ctx: Ctx = { m: IDENT, layer: -1, color: FG, lw: -1, dash: null, dashKey: '', depth: 0 };
    this.rays = [];
    for (const e of entities) {
      try {
        this.entity(e, ctx, sb);
      } catch (err) {
        this.skip(`${e?.type || '?'} (error)`);
      }
      if (sb.overflow) break;
    }
    if (sb.overflow) this.warnings.push(`"${name}": dibujo demasiado grande, se muestra parcialmente.`);

    // Rayos y líneas de construcción: se recortan a un tamaño acorde con el dibujo
    if (this.rays.length) {
      const has = sb.minx <= sb.maxx;
      const diag = has ? Math.hypot(sb.maxx - sb.minx, sb.maxy - sb.miny) || 1000 : 1000;
      const len = diag * 2;
      sb.trackBounds = false;
      for (const r of this.rays) {
        const x0 = r.both ? r.x - r.dx * len : r.x;
        const y0 = r.both ? r.y - r.dy * len : r.y;
        sb.stroke(r.st, [x0, y0, r.x + r.dx * len, r.y + r.dy * len], false);
      }
      sb.trackBounds = true;
    }
    return sb.finish();
  }

  private skip(type: string) {
    this.skipped[type] = (this.skipped[type] || 0) + 1;
  }

  private ensureLayer(name: string): number {
    const key = String(name ?? '0').toUpperCase();
    let idx = this.layerIndex.get(key);
    if (idx === undefined) {
      idx = this.layers.length;
      this.layers.push({ name: repairUtf8(String(name ?? '0')), color: FG, off: false, frozen: false, plot: true, count: 0 });
      this.layerIndex.set(key, idx);
      this.layerLw.push(-1);
      this.layerLtype.push('');
    }
    return idx;
  }

  private dashFor(name: string, scale: number): { dash: number[] | null; key: string } {
    const lt = this.ltypes.get(name.toUpperCase());
    if (!lt || !(scale > 0)) return { dash: null, key: '' };
    const dotLen = lt.length * 0.02;
    const dash = lt.pattern.map((v) => (v === 0 ? dotLen : Math.abs(v)) * scale);
    // El patrón debe empezar por trazo; si empieza por hueco se antepone un trazo nulo
    if (lt.pattern[0] < 0) dash.unshift(0);
    if (dash.length % 2 === 1) dash.push(0);
    return { dash, key: `${name.toUpperCase()}@${scale.toPrecision(5)}` };
  }

  private style(e: Ent, ctx: Ctx): Style {
    let layer = this.ensureLayer(e.layer);
    if (ctx.depth > 0 && ctx.layer >= 0 && (e.layer === '0' || e.layer === '' || e.layer == null)) layer = ctx.layer;

    let color: number;
    if (typeof e.color === 'number') color = e.color & 0xffffff;
    else {
      const ci = e.colorIndex;
      if (ci === 0) color = ctx.color;
      else if (ci >= 1 && ci <= 255) color = aciToRgb(ci);
      else color = this.layers[layer].color;
    }

    let lw: number;
    if (e.lineweight === LW_BYBLOCK) lw = ctx.lw;
    else if (e.lineweight === LW_BYLAYER || e.lineweight == null) lw = this.layerLw[layer];
    else lw = lineweightMm(e.lineweight);

    let dash: number[] | null = null;
    let dashKey = '';
    const ltName = String(e.lineType || '');
    const upper = ltName.toUpperCase();
    const s = this.ltscale * (e.lineTypeScale > 0 ? e.lineTypeScale : 1) * matScale(ctx.m);
    if (upper === 'BYBLOCK') {
      dash = ctx.dash;
      dashKey = ctx.dashKey;
    } else if (upper === '' || upper === 'BYLAYER') {
      const d = this.dashFor(this.layerLtype[layer] || '', s);
      dash = d.dash;
      dashKey = d.key;
    } else if (upper !== 'CONTINUOUS') {
      const d = this.dashFor(ltName, s);
      dash = d.dash;
      dashKey = d.key;
    }
    return { layer, color, lw, ww: 0, dash, dashKey };
  }

  private solidStyle(st: Style): Style {
    return st.dash ? { ...st, dash: null, dashKey: '' } : st;
  }

  // ───────────────────────── entidades ─────────────────────────

  private entity(e: Ent, ctx: Ctx, sb: SpaceBuilder) {
    if (!e || e.isVisible === false) return;
    switch (e.type) {
      case 'LINE': {
        const st = this.style(e, ctx);
        sb.stroke(st, applyMat(ctx.m, [e.startPoint.x, e.startPoint.y, e.endPoint.x, e.endPoint.y]), false);
        break;
      }
      case 'CIRCLE':
      case 'ARC': {
        const r = e.radius;
        if (!(r > 0)) break;
        const st = this.style(e, ctx);
        const m = this.withOcs(ctx.m, e.extrusionDirection);
        let a0 = 0;
        let sweep = TWO_PI;
        if (e.type === 'ARC') {
          a0 = e.startAngle || 0;
          sweep = ((e.endAngle || 0) - a0) % TWO_PI;
          if (sweep <= 1e-12) sweep += TWO_PI;
        }
        const pts: number[] = [];
        pushArc(pts, e.center.x, e.center.y, r, 0, 0, r, a0, sweep, true);
        sb.stroke(st, applyMat(m, pts), true);
        break;
      }
      case 'ELLIPSE': {
        const st = this.style(e, ctx);
        const ux = e.majorAxisEndPoint.x;
        const uy = e.majorAxisEndPoint.y;
        const uz = e.majorAxisEndPoint.z || 0;
        const ratio = e.axisRatio || 1;
        const n = e.extrusionDirection;
        const nl = n ? Math.hypot(n.x || 0, n.y || 0, n.z || 0) : 0;
        const nx = nl > 1e-12 ? (n.x || 0) / nl : 0;
        const ny = nl > 1e-12 ? (n.y || 0) / nl : 0;
        const nz = nl > 1e-12 ? (n.z || 0) / nl : 1;
        const vx = (ny * uz - nz * uy) * ratio;
        const vy = (nz * ux - nx * uz) * ratio;
        const a0 = e.startAngle || 0;
        let sweep = (e.endAngle ?? TWO_PI) - a0;
        if (sweep <= 1e-12) sweep += TWO_PI;
        if (sweep > TWO_PI) sweep = TWO_PI;
        const pts: number[] = [];
        pushArc(pts, e.center.x, e.center.y, ux, uy, vx, vy, a0, sweep, true);
        sb.stroke(st, applyMat(ctx.m, pts), true);
        break;
      }
      case 'LWPOLYLINE': {
        const closed = (e.flag & 512) !== 0;
        this.polyline(e, e.vertices || [], closed, e.constantWidth || 0, ctx, sb);
        break;
      }
      case 'POLYLINE2D':
        if (e.flag & 64) this.polyface(e, ctx, sb);
        else {
          const verts = (e.vertices || []).filter((v: Ent) => !(v.flag & 16));
          const cw = e.startWidth > 0 && e.startWidth === e.endWidth ? e.startWidth : 0;
          this.polyline(e, verts, (e.flag & 1) !== 0, cw, ctx, sb, e.startWidth || 0, e.endWidth || 0);
        }
        break;
      case 'POLYLINE3D': {
        const st = this.style(e, ctx);
        const pts: number[] = [];
        for (const v of e.vertices || []) if (!(v.flag & 16)) pts.push(v.x, v.y);
        if (e.flag & 1 && pts.length >= 4) pts.push(pts[0], pts[1]);
        sb.stroke(st, applyMat(ctx.m, pts), false);
        break;
      }
      case 'SPLINE': {
        const st = this.style(e, ctx);
        const cps: Ent[] = e.controlPoints || [];
        if (cps.length >= 2) {
          const ctrl: number[] = [];
          for (const p of cps) ctrl.push(p.x, p.y);
          const pts = sampleNurbs(e.degree || 3, e.knots || [], ctrl, e.weights, 10);
          sb.stroke(st, applyMat(ctx.m, pts), false);
        } else if ((e.fitPoints || []).length >= 2) {
          const fp: number[] = [];
          for (const p of e.fitPoints) fp.push(p.x, p.y);
          sb.stroke(st, applyMat(ctx.m, fitPointsToCurve(fp, (e.flag & 1) !== 0)), true);
        }
        break;
      }
      case 'TEXT':
        this.textEntity(e, e, ctx, sb);
        break;
      case 'ATTDEF':
        // Las definiciones de atributo sólo se ven fuera de bloques (muestran su etiqueta)
        if (ctx.depth === 0 && e.text) this.textEntity(e, { ...e.text, text: e.tag || e.text.text }, ctx, sb);
        break;
      case 'ATTRIB':
        // Se dibujan desde su INSERT (e.attribs)
        break;
      case 'MTEXT':
        this.mtext(e, ctx, sb);
        break;
      case 'INSERT':
        this.insert(e, ctx, sb);
        break;
      case 'DIMENSION':
        this.dimension(e, ctx, sb);
        break;
      case 'LEADER':
        this.leader(e, ctx, sb);
        break;
      case 'MULTILEADER':
        this.multileader(e, ctx, sb);
        break;
      case 'HATCH':
        this.hatch(e, ctx, sb);
        break;
      case 'SOLID':
      case 'TRACE': {
        const st = this.style(e, ctx);
        const m = this.withOcs(ctx.m, e.extrusionDirection);
        const c4 = e.corner4 || e.corner3;
        const ring = applyMat(m, [e.corner1.x, e.corner1.y, e.corner2.x, e.corner2.y, c4.x, c4.y, e.corner3.x, e.corner3.y]);
        sb.fill(st.layer, st.color, 1, [ring]);
        break;
      }
      case '3DFACE': {
        const st = this.style(e, ctx);
        const c4 = e.corner4 || e.corner3;
        const pts = [e.corner1.x, e.corner1.y, e.corner2.x, e.corner2.y, e.corner3.x, e.corner3.y, c4.x, c4.y, e.corner1.x, e.corner1.y];
        sb.stroke(st, applyMat(ctx.m, pts), false);
        break;
      }
      case 'POINT': {
        const st = this.solidStyle(this.style(e, ctx));
        sb.stroke(st, applyMat(ctx.m, [e.position.x, e.position.y, e.position.x, e.position.y]), false);
        break;
      }
      case 'RAY':
      case 'XLINE': {
        if (ctx.depth > 0) break;
        const st = this.style(e, ctx);
        const d = e.unitDirection || { x: 1, y: 0 };
        const len = Math.hypot(d.x, d.y);
        if (len < 1e-12) break;
        this.rays.push({ st, x: e.firstPoint.x, y: e.firstPoint.y, dx: d.x / len, dy: d.y / len, both: e.type === 'XLINE' });
        break;
      }
      case 'MLINE':
        this.mline(e, ctx, sb);
        break;
      case 'ACAD_TABLE': {
        const blk = this.blocksByHandle.get(String(e.blockRecordHandle || '').toUpperCase()) || this.blocksByName.get(String(e.name || '').toUpperCase());
        if (!blk) {
          this.skip('ACAD_TABLE');
          break;
        }
        const dir = e.directionVector || { x: 1, y: 0 };
        const m = mul(ctx.m, mul(translate(e.startPoint.x, e.startPoint.y), rotate(Math.atan2(dir.y || 0, dir.x || 1))));
        this.block(blk, e, m, ctx, sb);
        break;
      }
      case 'VIEWPORT':
        this.viewport(e, ctx, sb);
        break;
      case 'SEQEND':
      case 'VERTEX':
      case 'BLOCK':
      case 'ENDBLK':
        break;
      default:
        this.skip(String(e.type));
    }
  }

  private withOcs(m: Mat, ext: P3 | undefined): Mat {
    const o = ocsMat(ext);
    return o ? mul(m, o) : m;
  }

  /** Polilínea 2D con curvaturas y anchos. */
  private polyline(e: Ent, verts: Ent[], closed: boolean, constWidth: number, ctx: Ctx, sb: SpaceBuilder, defW0 = 0, defW1 = 0) {
    const n = verts.length;
    if (n === 0) return;
    const st = this.style(e, ctx);
    const m = this.withOcs(ctx.m, e.extrusionDirection);
    if (n === 1) {
      sb.stroke(this.solidStyle(st), applyMat(m, [verts[0].x, verts[0].y, verts[0].x, verts[0].y]), false);
      return;
    }
    const segCount = closed ? n : n - 1;
    let hasBulge = false;
    for (let i = 0; i < segCount; i++) if (verts[i].bulge) hasBulge = true;
    // Ancho uniforme (se dibuja como trazo grueso) o variable (trapecios rellenos)
    let uniform = constWidth > 0 ? constWidth : -1;
    let varWidth = false;
    if (constWidth <= 0) {
      for (let i = 0; i < segCount; i++) {
        const w0 = verts[i].startWidth || defW0;
        const w1 = verts[i].endWidth || defW1;
        if (w0 !== w1 || (uniform >= 0 && w0 !== uniform)) {
          varWidth = true;
          break;
        }
        uniform = w0;
      }
    }
    if (uniform < 0) uniform = 0;

    if (varWidth) {
      // Anchos variables (flechas, triángulos): cada tramo se rellena como un trapecio
      const rings: number[][] = [];
      for (let i = 0; i < segCount; i++) {
        const a = verts[i];
        const b = verts[(i + 1) % n];
        const w0 = a.startWidth || defW0;
        const w1 = a.endWidth || defW1;
        let path: number[];
        const arc = a.bulge ? bulgeArc(a.x, a.y, b.x, b.y, a.bulge) : null;
        if (arc) {
          const tmp: number[] = [];
          pushArc(tmp, arc.cx, arc.cy, arc.r, 0, 0, arc.r, arc.a0, arc.sweep, true);
          path = flattenCurve(tmp, 12);
        } else path = [a.x, a.y, b.x, b.y];
        const np = path.length / 2;
        if (w0 <= 0 && w1 <= 0) {
          sb.stroke(st, applyMat(m, path.slice()), false);
          continue;
        }
        const left: number[] = [];
        const right: number[] = [];
        for (let k = 0; k < np; k++) {
          const k0 = Math.max(0, k - 1);
          const k1 = Math.min(np - 1, k + 1);
          let tx = path[k1 * 2] - path[k0 * 2];
          let ty = path[k1 * 2 + 1] - path[k0 * 2 + 1];
          const tl = Math.hypot(tx, ty) || 1;
          tx /= tl;
          ty /= tl;
          const w = (w0 + ((w1 - w0) * k) / (np - 1)) / 2;
          left.push(path[k * 2] - ty * w, path[k * 2 + 1] + tx * w);
          right.push(path[k * 2] + ty * w, path[k * 2 + 1] - tx * w);
        }
        const ring = left.slice();
        for (let k = np - 1; k >= 0; k--) ring.push(right[k * 2], right[k * 2 + 1]);
        rings.push(applyMat(m, ring));
      }
      for (const r of rings) sb.fill(st.layer, st.color, 1, [r]);
      return;
    }

    const style = uniform > 0 ? { ...st, ww: uniform * matScale(m) } : st;
    if (!hasBulge) {
      const pts: number[] = [];
      for (const v of verts) pts.push(v.x, v.y);
      if (closed) pts.push(verts[0].x, verts[0].y);
      sb.stroke(style, applyMat(m, pts), false);
      return;
    }
    const pts: number[] = [verts[0].x, verts[0].y];
    for (let i = 0; i < segCount; i++) {
      const a = verts[i];
      const b = verts[(i + 1) % n];
      const arc = a.bulge ? bulgeArc(a.x, a.y, b.x, b.y, a.bulge) : null;
      if (arc) pushArc(pts, arc.cx, arc.cy, arc.r, 0, 0, arc.r, arc.a0, arc.sweep, false);
      else pushLineAsCurve(pts, a.x, a.y, b.x, b.y);
    }
    sb.stroke(style, applyMat(m, pts), true);
  }

  /** Malla policara: se dibujan las aristas visibles de cada cara. */
  private polyface(e: Ent, ctx: Ctx, sb: SpaceBuilder) {
    const st = this.style(e, ctx);
    const pts: Ent[] = [];
    const faces: Ent[] = [];
    for (const v of e.vertices || []) {
      if (v.flag & 64) pts.push(v);
      else if (v.flag & 128) faces.push(v);
    }
    if (faces.length === 0) {
      const flat: number[] = [];
      for (const v of pts) flat.push(v.x, v.y);
      sb.stroke(st, applyMat(ctx.m, flat), false);
      return;
    }
    const segs: number[] = [];
    for (const f of faces) {
      const idx = [f.polyfaceIndex0, f.polyfaceIndex1, f.polyfaceIndex2, f.polyfaceIndex3].filter((v) => v);
      for (let i = 0; i < idx.length; i++) {
        const a = idx[i];
        const b = idx[(i + 1) % idx.length];
        if (a < 0) continue; // arista invisible
        const pa = pts[Math.abs(a) - 1];
        const pb = pts[Math.abs(b) - 1];
        if (pa && pb) segs.push(pa.x, pa.y, pb.x, pb.y);
      }
    }
    sb.segments(st, applyMat(ctx.m, segs));
  }

  private textStyle(name: string | undefined): TextStyle | undefined {
    return this.styles.get(String(name || 'STANDARD').toUpperCase());
  }

  /** TEXT / ATTRIB / ATTDEF. `t` contiene los datos de texto y `e` las propiedades comunes. */
  private textEntity(e: Ent, t: Ent, ctx: Ctx, sb: SpaceBuilder) {
    const str = decodeTextCodes(String(t.text ?? ''));
    if (!str.trim()) return;
    const ts = this.textStyle(t.styleName);
    let h = t.textHeight > 0 ? t.textHeight : ts?.fixedHeight || 2.5;
    let wf = t.xScale > 0 ? t.xScale : ts?.wf || 1;
    const w = textWidthCap(str);
    if (!(w > 0)) return;
    let px = t.startPoint?.x || 0;
    let py = t.startPoint?.y || 0;
    let rot = t.rotation || 0;
    let dx = 0;
    let dy = 0;
    const ha = t.halign | 0;
    const va = t.valign | 0;
    if (ha !== 0 || va !== 0) {
      const ax = t.endPoint?.x || 0;
      const ay = t.endPoint?.y || 0;
      if (ha === 3 || ha === 5) {
        const ex = ax - px;
        const ey = ay - py;
        const dist = Math.hypot(ex, ey);
        if (dist > 1e-9) {
          rot = Math.atan2(ey, ex);
          if (ha === 3) h = dist / (w * wf);
          else wf = dist / (w * h);
        }
      } else {
        px = ax;
        py = ay;
        if (ha === 1 || ha === 4) dx = -w / 2;
        else if (ha === 2) dx = -w;
        if (ha === 4 || va === 2) dy = -0.5;
        else if (va === 3) dy = -1;
        else if (va === 1) dy = 0.3;
      }
    }
    const gen = t.generationFlag | 0;
    const sx = gen & 2 ? -1 : 1;
    const sy = gen & 4 ? -1 : 1;
    const st = this.style(e, ctx);
    const m = this.withOcs(ctx.m, t.extrusionDirection);
    const obl = Math.tan(t.obliqueAngle || 0);
    // Local (alturas de mayúscula) → entidad: T·R·cizalla·S
    let l: Mat = mul(translate(px, py), rotate(rot));
    l = mul(l, [h * wf * sx, 0, h * obl * sy, h * sy, 0, 0]);
    const f = mul(m, mul(l, translate(dx, dy)));
    sb.text({ layer: st.layer, color: st.color, x: f[4], y: f[5], a: f[0], b: f[1], c: f[2], d: f[3], w, text: str, bold: ts?.bold || undefined, italic: ts?.italic || undefined });
  }

  private mtext(e: Ent, ctx: Ctx, sb: SpaceBuilder, override?: { text?: string; x?: number; y?: number; height?: number; attachment?: number; dirX?: number; dirY?: number; width?: number }) {
    const raw = repairUtf8(String(override?.text ?? e.text ?? ''));
    if (!raw) return;
    const ts = this.textStyle(e.styleName);
    const h0 = (override?.height ?? e.textHeight) > 0 ? (override?.height ?? e.textHeight) : ts?.fixedHeight || 2.5;
    const baseWf = ts?.wf || 1;
    const rectW = (override?.width ?? e.rectWidth) > 0 ? (override?.width ?? e.rectWidth) : 0;
    const st = this.style(e, ctx);

    interface L { text: string; h: number; wf: number; w: number; color: number; bold: boolean; italic: boolean; align: number }
    const lines: L[] = [];
    for (const p of parseMText(raw)) {
      const h = p.hf < 0 ? -p.hf : h0 * p.hf;
      const wf = baseWf * p.wf;
      const color = p.color != null ? p.color : p.aci != null && p.aci >= 1 && p.aci <= 255 ? aciToRgb(p.aci) : st.color;
      const mk = (text: string): L => ({ text, h, wf, w: textWidthCap(text) * h * wf, color, bold: p.bold || !!ts?.bold, italic: p.italic || !!ts?.italic, align: p.align });
      const whole = mk(p.text);
      if (rectW > 0 && whole.w > rectW * 1.03 && p.text.indexOf(' ') >= 0) {
        // Ajuste de línea por palabras
        const words = p.text.split(' ');
        let cur = '';
        for (const word of words) {
          const trial = cur ? cur + ' ' + word : word;
          if (cur && textWidthCap(trial) * h * wf > rectW * 1.03) {
            lines.push(mk(cur));
            cur = word;
          } else cur = trial;
        }
        lines.push(mk(cur));
      } else lines.push(whole);
    }
    if (lines.length === 0) return;

    const spacing = (e.lineSpacing > 0 ? e.lineSpacing : 1) * (5 / 3);
    let total = 0;
    for (let i = 0; i < lines.length; i++) total += i === lines.length - 1 ? lines[i].h : lines[i].h * spacing;

    const att = override?.attachment ?? (e.attachmentPoint >= 1 && e.attachmentPoint <= 9 ? e.attachmentPoint : 1);
    const col = (att - 1) % 3;
    const row = Math.floor((att - 1) / 3);
    let rot = 0;
    const ddx = override?.dirX ?? e.direction?.x;
    const ddy = override?.dirY ?? e.direction?.y;
    if (ddx || ddy) rot = Math.atan2(ddy || 0, ddx || 0);
    else if (e.rotation) rot = e.rotation;
    const ix = override?.x ?? e.insertionPoint?.x ?? 0;
    const iy = override?.y ?? e.insertionPoint?.y ?? 0;
    const frame = mul(this.withOcs(ctx.m, e.extrusionDirection), mul(translate(ix, iy), rotate(rot)));
    const boxLeft = col === 0 ? 0 : col === 1 ? -rectW / 2 : -rectW;

    let y = row === 0 ? 0 : row === 1 ? total / 2 : total;
    for (const ln of lines) {
      const baseline = y - ln.h;
      y -= ln.h * spacing;
      if (!ln.text.trim()) continue;
      let x: number;
      if (ln.align !== 0 && rectW > 0) x = ln.align === 1 ? boxLeft : ln.align === 2 ? boxLeft + (rectW - ln.w) / 2 : boxLeft + rectW - ln.w;
      else x = col === 0 ? 0 : col === 1 ? -ln.w / 2 : -ln.w;
      const f = mul(frame, [ln.h * ln.wf, 0, 0, ln.h, x, baseline]);
      sb.text({ layer: st.layer, color: ln.color, x: f[4], y: f[5], a: f[0], b: f[1], c: f[2], d: f[3], w: textWidthCap(ln.text), text: ln.text, bold: ln.bold || undefined, italic: ln.italic || undefined });
    }
  }

  /** Dibuja el contenido de un bloque con la matriz dada; `ref` aporta las propiedades PorBloque. */
  private block(blk: Ent, ref: Ent, m: Mat, ctx: Ctx, sb: SpaceBuilder) {
    if (ctx.depth >= MAX_DEPTH) return;
    const key = String(blk.name).toUpperCase();
    if (this.active.has(key)) return; // referencia circular
    const st = this.style(ref, ctx);
    const child: Ctx = { m, layer: st.layer, color: st.color, lw: st.lw, dash: st.dash, dashKey: st.dashKey, depth: ctx.depth + 1 };
    this.active.add(key);
    try {
      for (const ent of blk.entities || []) {
        try {
          this.entity(ent, child, sb);
        } catch {
          this.skip(`${ent?.type || '?'} (error)`);
        }
        if (sb.overflow) break;
      }
    } finally {
      this.active.delete(key);
    }
  }

  private insert(e: Ent, ctx: Ctx, sb: SpaceBuilder) {
    const blk = this.blocksByName.get(String(e.name || '').toUpperCase());
    if (blk && blk.entities && blk.entities.length) {
      const bp = blk.basePoint || { x: 0, y: 0 };
      const sx = e.xScale || 1;
      const sy = e.yScale || 1;
      const base = mul(this.withOcs(ctx.m, e.extrusionDirection), mul(translate(e.insertionPoint.x, e.insertionPoint.y), rotate(e.rotation || 0)));
      const local = mul(scaleMat(sx, sy), translate(-(bp.x || 0), -(bp.y || 0)));
      const cols = Math.max(1, Math.min(1000, e.columnCount | 0 || 1));
      const rows = Math.max(1, Math.min(1000, e.rowCount | 0 || 1));
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const m = cols * rows === 1 ? mul(base, local) : mul(base, mul(translate(c * (e.columnSpacing || 0), r * (e.rowSpacing || 0)), local));
          this.block(blk, e, m, ctx, sb);
          if (sb.overflow) return;
        }
      }
    }
    // Los atributos están en coordenadas del espacio que contiene al INSERT
    if (e.attribs && e.attribs.length) {
      const st = this.style(e, ctx);
      const child: Ctx = { m: ctx.m, layer: st.layer, color: st.color, lw: st.lw, dash: st.dash, dashKey: st.dashKey, depth: ctx.depth + 1 };
      for (const a of e.attribs) {
        if (a.isVisible === false || a.flags & 1 || !a.text) continue;
        this.textEntity(a, a.text, child, sb);
      }
    }
  }

  private dimension(e: Ent, ctx: Ctx, sb: SpaceBuilder) {
    const blk = this.blocksByName.get(String(e.name || '').toUpperCase());
    if (blk && blk.entities && blk.entities.length) {
      const ip = e.insertionPoint;
      const m = ip && (ip.x || ip.y) ? mul(ctx.m, translate(ip.x, ip.y)) : ctx.m;
      this.block(blk, e, m, ctx, sb);
      return;
    }
    // Sin bloque de cota: se muestra al menos el texto de la medida
    const ds = this.dimStyles.get(String(e.styleName || '').toUpperCase());
    const h = (ds?.DIMTXT > 0 ? ds.DIMTXT : 2.5) * (ds?.DIMSCALE > 0 ? ds.DIMSCALE : 1);
    let text = String(e.text || '');
    const meas = typeof e.measurement === 'number' ? e.measurement.toFixed(Math.max(0, Math.min(8, ds?.DIMDEC ?? 2))) : '';
    text = text ? text.replace(/<>/g, meas) : meas;
    if (!text || !e.textPoint) return;
    this.mtext(e, ctx, sb, { text, x: e.textPoint.x, y: e.textPoint.y, height: h, attachment: 5, dirX: Math.cos(e.textRotation || 0), dirY: Math.sin(e.textRotation || 0), width: 0 });
  }

  private arrowSize(styleName: string | undefined): number {
    const ds = this.dimStyles.get(String(styleName || '').toUpperCase());
    const h = this.db.header || {};
    const asz = ds?.DIMASZ > 0 ? ds.DIMASZ : h.DIMASZ > 0 ? h.DIMASZ : 2.5;
    const sc = ds?.DIMSCALE > 0 ? ds.DIMSCALE : h.DIMSCALE > 0 ? h.DIMSCALE : 1;
    return asz * sc;
  }

  private arrow(st: Style, m: Mat, tipX: number, tipY: number, fromX: number, fromY: number, size: number, sb: SpaceBuilder) {
    const dx = fromX - tipX;
    const dy = fromY - tipY;
    const len = Math.hypot(dx, dy);
    if (!(size > 0) || len < size * 1.5) return;
    const ux = dx / len;
    const uy = dy / len;
    const bx = tipX + ux * size;
    const by = tipY + uy * size;
    const hw = size / 6;
    sb.fill(st.layer, st.color, 1, [applyMat(m, [tipX, tipY, bx - uy * hw, by + ux * hw, bx + uy * hw, by - ux * hw])]);
  }

  private leader(e: Ent, ctx: Ctx, sb: SpaceBuilder) {
    const verts: Ent[] = e.vertices || [];
    if (verts.length < 2) return;
    const st = this.style(e, ctx);
    const pts: number[] = [];
    for (const v of verts) pts.push(v.x, v.y);
    if (e.isArrowheadEnabled !== false) this.arrow(st, ctx.m, pts[0], pts[1], pts[2], pts[3], this.arrowSize(e.styleName), sb);
    if (e.isSpline && verts.length > 2) sb.stroke(st, applyMat(ctx.m, fitPointsToCurve(pts, false)), true);
    else sb.stroke(st, applyMat(ctx.m, pts), false);
  }

  private multileader(e: Ent, ctx: Ctx, sb: SpaceBuilder) {
    const st = this.style(e, ctx);
    const sc = e.contentScale > 0 ? e.contentScale : 1;
    const asz = (e.arrowheadSize > 0 ? e.arrowheadSize : 0) * sc;
    for (const sec of e.leaderSections || []) {
      const last = sec.lastLeaderLinePointSet !== false ? sec.lastLeaderLinePoint : null;
      for (const ll of sec.leaderLines || []) {
        const pts: number[] = [];
        for (const v of ll.vertices || []) pts.push(v.x, v.y);
        if (last) pts.push(last.x, last.y);
        if (pts.length < 4) continue;
        if (asz > 0) this.arrow(st, ctx.m, pts[0], pts[1], pts[2], pts[3], asz, sb);
        if (last && e.doglegEnabled !== false && sec.doglegVector && sec.doglegLength > 0) {
          const dl = sec.doglegLength * sc;
          pts.push(last.x + sec.doglegVector.x * dl, last.y + sec.doglegVector.y * dl);
        }
        sb.stroke(st, applyMat(ctx.m, pts), false);
      }
    }
    const content = repairWideAscii(String(e.textContent || ''));
    if (content && e.textAnchor) {
      const dir = e.textDirection || { x: 1, y: 0 };
      // La alineación sigue el lado por el que llega la directriz
      const first = e.leaderSections?.[0];
      const leftSide = first?.doglegVector ? first.doglegVector.x * dir.x + first.doglegVector.y * dir.y < 0 : false;
      this.mtext(e, ctx, sb, {
        text: content,
        x: e.textAnchor.x,
        y: e.textAnchor.y,
        height: e.textHeight > 0 ? e.textHeight : 2.5,
        attachment: leftSide ? 3 : 1,
        dirX: dir.x,
        dirY: dir.y,
        width: 0
      });
    }
    const bc = e.blockContent;
    if (e.hasBlock && bc?.blockContentId) {
      const blk = this.blocksByHandle.get(String(bc.blockContentId).toUpperCase());
      if (blk && bc.position) {
        const s = bc.scale || { x: 1, y: 1 };
        const m = mul(ctx.m, mul(translate(bc.position.x, bc.position.y), mul(rotate(bc.rotation || 0), scaleMat(s.x || 1, s.y || 1))));
        this.block(blk, e, m, ctx, sb);
      }
    }
  }

  private mline(e: Ent, ctx: Ctx, sb: SpaceBuilder) {
    const verts: Ent[] = e.vertices || [];
    if (verts.length < 2) return;
    const st = this.style(e, ctx);
    const nLines = Math.max(1, e.numberOfLines | 0 || verts[0].lines?.length || 1);
    for (let j = 0; j < nLines; j++) {
      const pts: number[] = [];
      for (const v of verts) {
        const off = v.lines?.[j]?.segmentParams?.[0] ?? 0;
        const md = v.miterDirection || { x: 0, y: 0 };
        pts.push(v.vertex.x + md.x * off, v.vertex.y + md.y * off);
      }
      if (e.flags & 2 && pts.length >= 4) pts.push(pts[0], pts[1]);
      sb.stroke(st, applyMat(ctx.m, pts), false);
    }
  }

  /** Contornos de un HATCH como polígonos planos en coordenadas locales. */
  private hatchLoops(e: Ent): number[][] {
    const loops: number[][] = [];
    for (const path of e.boundaryPaths || []) {
      let pts: number[] = [];
      if (path.vertices) {
        const vs: Ent[] = path.vertices;
        const n = vs.length;
        if (n < 2) continue;
        const curve: number[] = [vs[0].x, vs[0].y];
        let hasArc = false;
        const segCount = path.isClosed === false ? n - 1 : n;
        for (let i = 0; i < segCount; i++) {
          const a = vs[i];
          const b = vs[(i + 1) % n];
          const arc = a.bulge ? bulgeArc(a.x, a.y, b.x, b.y, a.bulge) : null;
          if (arc) {
            hasArc = true;
            pushArc(curve, arc.cx, arc.cy, arc.r, 0, 0, arc.r, arc.a0, arc.sweep, false);
          } else pushLineAsCurve(curve, a.x, a.y, b.x, b.y);
        }
        if (hasArc) pts = flattenCurve(curve, 10);
        else for (const v of vs) pts.push(v.x, v.y);
      } else if (path.edges) {
        for (const ed of path.edges as Ent[]) {
          if (ed.type === 1) {
            pts.push(ed.start.x, ed.start.y, ed.end.x, ed.end.y);
          } else if (ed.type === 2 || ed.type === 3) {
            let a0 = ed.startAngle || 0;
            let span = ((((ed.endAngle || 0) - a0) % TWO_PI) + TWO_PI) % TWO_PI;
            if (span < 1e-12) span = TWO_PI;
            let sweep = span;
            if (ed.isCCW === false || ed.isCCW === 0) {
              // En sentido horario los ángulos vienen reflejados respecto al eje X
              a0 = -a0;
              sweep = -span;
            }
            const curve: number[] = [];
            if (ed.type === 2) pushArc(curve, ed.center.x, ed.center.y, ed.radius, 0, 0, ed.radius, a0, sweep, true);
            else {
              const ux = ed.end.x;
              const uy = ed.end.y;
              const ratio = ed.lengthOfMinorAxis || 1;
              pushArc(curve, ed.center.x, ed.center.y, ux, uy, -uy * ratio, ux * ratio, a0, sweep, true);
            }
            const flat = flattenCurve(curve, 10);
            for (const v of flat) pts.push(v);
          } else if (ed.type === 4) {
            const cps: Ent[] = ed.controlPoints || [];
            if (cps.length >= 2) {
              const ctrl: number[] = [];
              const wts: number[] = [];
              for (const p of cps) {
                ctrl.push(p.x, p.y);
                wts.push(p.weight ?? 1);
              }
              for (const v of sampleNurbs(ed.degree || 3, ed.knots || [], ctrl, wts, 8)) pts.push(v);
            } else if ((ed.fitDatum || []).length >= 2) {
              const fp: number[] = [];
              for (const p of ed.fitDatum) fp.push(p.x, p.y);
              for (const v of flattenCurve(fitPointsToCurve(fp, false), 8)) pts.push(v);
            }
          }
        }
      }
      if (pts.length >= 6) loops.push(pts);
    }
    return loops;
  }

  private hatch(e: Ent, ctx: Ctx, sb: SpaceBuilder) {
    const loops = this.hatchLoops(e);
    if (loops.length === 0) return;
    const st = this.solidStyle(this.style(e, ctx));
    const m = this.withOcs(ctx.m, e.extrusionDirection);
    const fillAll = (color: number, alpha: number) => sb.fill(st.layer, color, alpha, loops.map((l) => applyMat(m, l.slice())));

    if (e.solidFill === 1 || e.gradientFlag === 1) {
      let color = st.color;
      const g = e.gradientColors?.[0];
      if (e.gradientFlag === 1 && g && typeof g.rgb === 'number') color = g.rgb & 0xffffff;
      fillAll(color, 1);
      return;
    }
    const defs: HatchLineDef[] = [];
    for (const d of e.definitionLines || []) {
      defs.push({ angle: d.angle || 0, baseX: d.base?.x || 0, baseY: d.base?.y || 0, offX: d.offset?.x || 0, offY: d.offset?.y || 0, dashes: (d.dashLengths || []).map(Number) });
    }
    if (defs.length === 0) {
      fillAll(st.color, 0.25);
      return;
    }
    const budget = Math.min(MAX_HATCH_SEGMENTS_PER_HATCH, MAX_HATCH_SEGMENTS_TOTAL - this.hatchSegments);
    const segs = budget > 0 ? hatchPatternSegments(loops, defs, budget) : null;
    if (!segs) {
      // Patrón demasiado denso: se sustituye por un relleno tenue
      fillAll(st.color, 0.25);
      return;
    }
    this.hatchSegments += segs.length / 4;
    sb.segments(st, applyMat(m, segs));
  }

  private viewport(e: Ent, ctx: Ctx, sb: SpaceBuilder) {
    if (sb.isModel || ctx.depth > 0) return;
    const w = e.width;
    const h = e.height;
    if (!(w > 0) || !(h > 0) || !(e.viewHeight > 0)) return;
    // La ventana general del layout (id 1) representa al propio espacio papel
    if (e.viewportId === 1 || this.overallViewports.has(String(e.handle || '').toUpperCase())) return;
    if (e.statusBitFlags & 0x20000) return; // ventana desactivada
    const dir = e.viewDirection || { x: 0, y: 0, z: 1 };
    const dl = Math.hypot(dir.x || 0, dir.y || 0, dir.z || 0) || 1;
    if (Math.abs((dir.z || 0) / dl) < 0.999) {
      this.skip('VIEWPORT (vista 3D)');
      return;
    }
    const st = this.solidStyle(this.style(e, ctx));
    const cx = e.viewportCenter.x;
    const cy = e.viewportCenter.y;
    const s = h / e.viewHeight;
    const twist = e.viewTwistAngle || 0;
    const tgt = e.targetPoint || { x: 0, y: 0 };
    const dc = e.displayCenter || { x: 0, y: 0 };
    // papel = centro + s · (R(giro)·(p − objetivo) − centroVista)
    let m: Mat = translate(-(tgt.x || 0), -(tgt.y || 0));
    m = mul(rotate(twist), m);
    m = mul(translate(-(dc.x || 0), -(dc.y || 0)), m);
    m = mul(scaleMat(s, s), m);
    m = mul(translate(cx, cy), m);
    const frozen: number[] = [];
    for (const id of e.frozenLayerIds || []) {
      const li = this.layerByHandle.get(String(id).toUpperCase());
      if (li !== undefined) frozen.push(li);
    }
    sb.viewports.push({ layer: st.layer, x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2, m: m as ViewportRef['m'], frozen });
    sb.stroke(st, [cx - w / 2, cy - h / 2, cx + w / 2, cy - h / 2, cx + w / 2, cy + h / 2, cx - w / 2, cy + h / 2, cx - w / 2, cy - h / 2], false);
  }
}

export function buildDrawing(db: unknown): Drawing {
  return new DrawingBuilder(db).build();
}
