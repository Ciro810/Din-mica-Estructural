// Exportación de la vista 3D actual a PDF (imagen de alta resolución sobre la hoja).
import type { View3D } from '../ifc/view3d';
import { MM_TO_PT, Paper, PdfPainter, createPdf, pdfBytes } from './pdfdoc';

export interface IfcPdfOptions {
  paper: Paper;
  orientation: 'auto' | 'portrait' | 'landscape';
  /** true: reencuadra todo el modelo visible en la hoja; false: lo que se ve en pantalla. */
  fitAll: boolean;
  /** Puntos por pulgada de la imagen. */
  dpi: number;
  marginMm: number;
  /** Título en la cabecera (vacío = sin cabecera). */
  header: string;
  /** Texto a pie de página (vacío = sin pie). */
  footer: string;
  title: string;
}

export async function exportIfcPdf(view: View3D, o: IfcPdfOptions, progress?: (m: string) => void): Promise<Uint8Array> {
  const landscape = o.orientation === 'auto' ? true : o.orientation === 'landscape';
  const pw = landscape ? o.paper.h : o.paper.w;
  const ph = landscape ? o.paper.w : o.paper.h;
  progress?.('Preparando documento…');
  const doc = await createPdf(pw, ph, o.title);
  const headerMm = o.header ? 7 : 0;
  const footerMm = o.footer ? 5 : 0;
  const x = o.marginMm;
  const yTop = o.marginMm + headerMm;
  const w = pw - 2 * o.marginMm;
  const h = ph - 2 * o.marginMm - headerMm - footerMm;

  progress?.('Renderizando vista…');
  await new Promise((r) => setTimeout(r, 30));
  const shot = view.snapshot(Math.round((w / 25.4) * o.dpi), Math.round((h / 25.4) * o.dpi), o.fitAll);
  if (!shot.dataUrl || shot.dataUrl.length < 100) throw new Error('No se pudo capturar la vista 3D.');
  doc.addImage(shot.dataUrl, 'JPEG', x * MM_TO_PT, yTop * MM_TO_PT, w * MM_TO_PT, h * MM_TO_PT, undefined, 'FAST');

  const H = ph * MM_TO_PT;
  const painter = new PdfPainter(doc);
  if (o.header) {
    const size = 3.4 * MM_TO_PT;
    painter.text(o.header, size, 0, 0, size, x * MM_TO_PT, H - (o.marginMm + 4.6) * MM_TO_PT, 0x111111, true, false);
  }
  if (o.footer) {
    const size = 2.2 * MM_TO_PT;
    painter.text(o.footer, size, 0, 0, size, x * MM_TO_PT, (o.marginMm + 0.8) * MM_TO_PT, 0x555555, false, false);
  }
  painter.flush();
  progress?.('Comprimiendo PDF…');
  await new Promise((r) => setTimeout(r, 0));
  return pdfBytes(doc);
}
