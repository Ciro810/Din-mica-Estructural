// Modelo de escena 2D ("display list") que produce el constructor a partir del DWG/DXF.
// Es independiente del destino: lo pintan igual el canvas de pantalla y el PDF vectorial.

export interface SceneLayer {
  name: string;
  /** 0xRRGGBB o FG (-1). */
  color: number;
  off: boolean;
  frozen: boolean;
  /** false si la capa está marcada como "no trazar". */
  plot: boolean;
  /** Número de primitivas dibujadas en la capa. */
  count: number;
}

/** Lote de trazos con el mismo estilo. */
export interface StrokeBatch {
  layer: number;
  color: number;
  /** Grosor de trazado en mm; -1 = predeterminado. */
  lw: number;
  /** Anchura en unidades del dibujo (polilíneas con ancho); 0 = sin ancho. */
  ww: number;
  /** Patrón de trazos en unidades del dibujo, o null si es continuo. */
  dash: number[] | null;
  /** Coordenadas planas x,y de todos los trazados del lote. */
  coords: Float64Array;
  /** Índice (en vértices) donde empieza cada trazado; longitud = nº de trazados + 1. */
  starts: Uint32Array;
  /** 1 si el trazado es de cúbicas (punto inicial + ternas c1,c2,p); 0 si es polilínea. */
  curved: Uint8Array;
}

/** Lote de rellenos (regla par-impar) con el mismo estilo. */
export interface FillBatch {
  layer: number;
  color: number;
  alpha: number;
  coords: Float64Array;
  /** Inicio (en vértices) de cada anillo; longitud = nº de anillos + 1. */
  rings: Uint32Array;
  /** Primer anillo de cada polígono; longitud = nº de polígonos + 1. */
  polys: Uint32Array;
}

/**
 * Texto de una línea. (a,b,c,d) lleva del sistema local del texto —unidad = altura
 * de mayúsculas, x a lo largo de la línea base, y hacia arriba— al sistema del dibujo.
 */
export interface TextItem {
  layer: number;
  color: number;
  x: number;
  y: number;
  a: number;
  b: number;
  c: number;
  d: number;
  /** Ancho del texto en unidades locales (para descartar fuera de vista). */
  w: number;
  text: string;
  bold?: boolean;
  italic?: boolean;
}

/** Ventana gráfica de un layout: muestra el espacio modelo recortado y transformado. */
export interface ViewportRef {
  layer: number;
  /** Rectángulo de recorte en coordenadas de papel. */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Transformación modelo → papel. */
  m: [number, number, number, number, number, number];
  /** Capas congeladas sólo en esta ventana. */
  frozen: number[];
}

export interface Space {
  name: string;
  isModel: boolean;
  strokes: StrokeBatch[];
  fills: FillBatch[];
  texts: TextItem[];
  viewports: ViewportRef[];
  /** Extensión [minx, miny, maxx, maxy]; null si está vacío. */
  bbox: [number, number, number, number] | null;
  /** Nº de primitivas (trazados + rellenos + textos). */
  count: number;
}

export interface Drawing {
  layers: SceneLayer[];
  spaces: Space[];
  /** INSUNITS del dibujo (0 = sin unidades, 4 = mm, 5 = cm, 6 = m…). */
  units: number;
  version: string;
  entityCount: number;
  /** Tipos de entidad no representados → cantidad. */
  skipped: Record<string, number>;
  warnings: string[];
}

/** Nombre legible de INSUNITS y factor a milímetros (0 si no aplica). */
export const UNIT_INFO: Record<number, { name: string; abbr: string; mm: number }> = {
  0: { name: 'Sin unidades', abbr: 'u', mm: 0 },
  1: { name: 'Pulgadas', abbr: 'in', mm: 25.4 },
  2: { name: 'Pies', abbr: 'ft', mm: 304.8 },
  4: { name: 'Milímetros', abbr: 'mm', mm: 1 },
  5: { name: 'Centímetros', abbr: 'cm', mm: 10 },
  6: { name: 'Metros', abbr: 'm', mm: 1000 },
  7: { name: 'Kilómetros', abbr: 'km', mm: 1e6 },
  10: { name: 'Yardas', abbr: 'yd', mm: 914.4 },
  14: { name: 'Decímetros', abbr: 'dm', mm: 100 }
};

/** Buffers transferibles de un dibujo (para postMessage sin copia). */
export function drawingTransferables(d: Drawing): ArrayBuffer[] {
  const out: ArrayBuffer[] = [];
  for (const s of d.spaces) {
    for (const b of s.strokes) out.push(b.coords.buffer as ArrayBuffer, b.starts.buffer as ArrayBuffer, b.curved.buffer as ArrayBuffer);
    for (const f of s.fills) out.push(f.coords.buffer as ArrayBuffer, f.rings.buffer as ArrayBuffer, f.polys.buffer as ArrayBuffer);
  }
  return out;
}
