// Exportación vectorial de un espacio del dibujo a PDF.
import type { Mat } from '../dwg/geom';
import { ColorMode, PaintOptions, paintSpace } from '../dwg/paint';
import type { Drawing } from '../dwg/scene';
import { MM_TO_PT, Paper, PdfPainter, createPdf, pdfBytes } from './pdfdoc';

export interface DwgPdfOptions {
  paper: Paper;
  orientation: 'auto' | 'portrait' | 'landscape';
  /** Zona a trazar en coordenadas del dibujo [minx, miny, maxx, maxy]. */
  area: [number, number, number, number];
  /** 'fit' ajusta a la página; un número N traza a escala 1:N. */
  scale: 'fit' | number;
  /** Milímetros reales por unidad del dibujo (para escalas 1:N). */
  unitMm: number;
  colorMode: ColorMode;
  marginMm: number;
  lineweights: boolean;
  layerVisible: ArrayLike<boolean>;
  /** Texto opcional a pie de página. */
  footer?: string;
  title: string;
}

export interface DwgPdfResult {
  bytes: Uint8Array;
  /** true si a la escala elegida el contenido no cabe y queda recortado. */
  clipped: boolean;
  /** Denominador de la escala resultante (0 si no se conocen las unidades). */
  scaleDenominator: number;
  pageWidthMm: number;
  pageHeightMm: number;
}

export type ProgressFn = (message: string) => void;

const nextTick = () => new Promise<void>((r) => setTimeout(r, 0));

export async function exportDwgPdf(drawing: Drawing, spaceIndex: number, o: DwgPdfOptions, progress?: ProgressFn): Promise<DwgPdfResult> {
  const space = drawing.spaces[spaceIndex];
  const [ax0, ay0, ax1, ay1] = o.area;
  const aw = Math.max(ax1 - ax0, 1e-9);
  const ah = Math.max(ay1 - ay0, 1e-9);

  let landscape: boolean;
  if (o.orientation === 'auto') landscape = aw > ah;
  else landscape = o.orientation === 'landscape';
  const pw = landscape ? o.paper.h : o.paper.w;
  const ph = landscape ? o.paper.w : o.paper.h;

  progress?.('Preparando documento…');
  const doc = await createPdf(pw, ph, o.title);
  const W = pw * MM_TO_PT;
  const H = ph * MM_TO_PT;
  const footerMm = o.footer ? 4 : 0;
  const m = o.marginMm * MM_TO_PT;
  const cx0 = m;
  const cy0 = m + footerMm * MM_TO_PT;
  const cw = Math.max(W - 2 * m, 10);
  const ch = Math.max(H - 2 * m - footerMm * MM_TO_PT, 10);

  // Puntos de PDF por unidad del dibujo
  let s: number;
  let clipped = false;
  if (o.scale === 'fit') s = Math.min(cw / aw, ch / ah);
  else {
    s = (o.unitMm / o.scale) * MM_TO_PT;
    clipped = aw * s > cw * 1.001 || ah * s > ch * 1.001;
  }
  const tx = cx0 + cw / 2 - s * (ax0 + aw / 2);
  const ty = cy0 + ch / 2 - s * (ay0 + ah / 2);
  const xf: Mat = [s, 0, 0, s, tx, ty];

  const painter = new PdfPainter(doc);
  // Con ajuste a página se recorta exactamente a la zona elegida; a escala fija, al área útil
  let clip: [number, number, number, number] = [cx0, cy0, cx0 + cw, cy0 + ch];
  if (o.scale === 'fit') {
    const px0 = s * ax0 + tx, py0 = s * ay0 + ty, px1 = s * ax1 + tx, py1 = s * ay1 + ty;
    clip = [Math.max(clip[0], px0), Math.max(clip[1], py0), Math.min(clip[2], px1), Math.min(clip[3], py1)];
  }
  painter.pushClip(clip[0], clip[1], clip[2], clip[3]);

  const opts: PaintOptions = {
    layerVisible: o.layerVisible,
    fg: 0x000000,
    lightBackground: true,
    colorMode: o.colorMode,
    unitsPerMm: MM_TO_PT,
    defaultWidth: o.lineweights ? 0.18 * MM_TO_PT : 0.13 * MM_TO_PT,
    minWidth: 0.05 * MM_TO_PT,
    useLineweights: o.lineweights,
    cull: clip,
    // En papel se conserva texto muy pequeño: 0,35 pt ≈ 0,12 mm de alto
    textGreek: 0.35,
    textSkip: 0.12,
    plotOnly: true,
    pixel: 0.24
  };

  progress?.('Trazando geometría…');
  const gen = paintSpace(painter, drawing, space, xf, opts);
  let last = performance.now();
  while (!gen.next().done) {
    const now = performance.now();
    if (now - last > 40) {
      await nextTick();
      last = performance.now();
    }
  }
  painter.popClip();

  if (o.footer) {
    const size = 2.2 * MM_TO_PT; // alto de mayúsculas ≈ 2,2 mm
    painter.text(o.footer, size, 0, 0, size, cx0, m + 0.6 * MM_TO_PT, 0x555555, false, false);
  }
  painter.flush();

  progress?.('Comprimiendo PDF…');
  await nextTick();
  const bytes = pdfBytes(doc);
  const denom = o.unitMm > 0 ? (o.unitMm * MM_TO_PT) / s : 0;
  return { bytes, clipped, scaleDenominator: denom, pageWidthMm: pw, pageHeightMm: ph };
}
