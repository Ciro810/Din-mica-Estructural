// Utilidades comunes de PDF: tamaños de papel, documento jsPDF con la fuente Unicode
// empaquetada y pintor vectorial que escribe operadores PDF directamente.
import { jsPDF } from 'jspdf';
import { CAP_RATIO } from '../dwg/metrics';
import type { Painter } from '../dwg/paint';

export interface Paper {
  id: string;
  name: string;
  /** Milímetros, en vertical. */
  w: number;
  h: number;
}

export const PAPERS: Paper[] = [
  { id: 'a4', name: 'A4', w: 210, h: 297 },
  { id: 'a3', name: 'A3', w: 297, h: 420 },
  { id: 'a2', name: 'A2', w: 420, h: 594 },
  { id: 'a1', name: 'A1', w: 594, h: 841 },
  { id: 'a0', name: 'A0', w: 841, h: 1189 },
  { id: 'letter', name: 'Carta', w: 215.9, h: 279.4 },
  { id: 'legal', name: 'Oficio', w: 215.9, h: 355.6 },
  { id: 'tabloid', name: 'Tabloide', w: 279.4, h: 431.8 }
];

export const MM_TO_PT = 72 / 25.4;
const FONT_NAME = 'VisorSans';
const FONT_FILE = 'VisorSans.ttf';
/** Tamaño de fuente fijo en el PDF; el tamaño real lo da la matriz de cada texto. */
const FS = 10;

let fontBase64: Promise<string> | null = null;

function loadFontBase64(): Promise<string> {
  if (!fontBase64) {
    fontBase64 = fetch('fonts/LiberationSans-Regular.ttf')
      .then((r) => {
        if (!r.ok) throw new Error('No se pudo cargar la fuente del PDF');
        return r.arrayBuffer();
      })
      .then((buf) => {
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[]);
        return btoa(bin);
      });
    fontBase64.catch(() => (fontBase64 = null));
  }
  return fontBase64;
}

/** Crea un documento de una página (medidas en mm) con la fuente Unicode registrada. */
export async function createPdf(widthMm: number, heightMm: number, title: string): Promise<jsPDF> {
  const w = widthMm * MM_TO_PT;
  const h = heightMm * MM_TO_PT;
  const doc = new jsPDF({ unit: 'pt', format: [w, h], orientation: w > h ? 'landscape' : 'portrait', compress: true, putOnlyUsedFonts: true });
  doc.setProperties({ title, creator: 'Visor CAD', subject: 'Exportado desde Visor CAD' });
  try {
    const b64 = await loadFontBase64();
    doc.addFileToVFS(FONT_FILE, b64);
    doc.addFont(FONT_FILE, FONT_NAME, 'normal', undefined, 'Identity-H');
    doc.setFont(FONT_NAME, 'normal');
  } catch {
    doc.setFont('helvetica', 'normal'); // sin la fuente empaquetada sólo se garantiza Latin-1
  }
  doc.setFontSize(FS);
  return doc;
}

export function pdfBytes(doc: jsPDF): Uint8Array {
  return new Uint8Array(doc.output('arraybuffer'));
}

const n2 = (v: number): string => {
  const r = Math.round(v * 100) / 100;
  return r === 0 ? '0' : '' + r;
};
const n4 = (v: number): string => {
  const r = Math.round(v * 10000) / 10000;
  return r === 0 ? '0' : '' + r;
};
const rgbOp = (rgb: number, op: string): string => `${n4(((rgb >> 16) & 255) / 255)} ${n4(((rgb >> 8) & 255) / 255)} ${n4((rgb & 255) / 255)} ${op}`;

/**
 * Pintor que emite operadores PDF (coordenadas en puntos, origen abajo a la izquierda).
 * Escribe directamente en el contenido de la página para manejar dibujos grandes.
 */
export class PdfPainter implements Painter {
  private buf: string[] = [];
  private size = 0;
  private pageH: number;
  private textRgb = -2;

  constructor(private doc: jsPDF) {
    this.pageH = doc.internal.pageSize.getHeight();
    this.raw('1 J 1 j');
  }

  private raw(s: string) {
    this.buf.push(s);
    this.size += s.length;
    if (this.size > 1 << 18) this.flush();
  }

  flush() {
    if (this.buf.length) {
      (this.doc.internal as unknown as { write(s: string): void }).write(this.buf.join('\n'));
      this.buf = [];
      this.size = 0;
    }
  }

  beginStroke(rgb: number, width: number, dash: number[] | null) {
    this.raw(`${rgbOp(rgb, 'RG')} ${n4(Math.max(width, 0.01))} w ${dash && dash.length ? '[' + dash.map(n2).join(' ') + '] 0 d' : '[] 0 d'}`);
  }
  moveTo(x: number, y: number) {
    this.raw(n2(x) + ' ' + n2(y) + ' m');
  }
  lineTo(x: number, y: number) {
    this.raw(n2(x) + ' ' + n2(y) + ' l');
  }
  curveTo(x1: number, y1: number, x2: number, y2: number, x: number, y: number) {
    this.raw(`${n2(x1)} ${n2(y1)} ${n2(x2)} ${n2(y2)} ${n2(x)} ${n2(y)} c`);
  }
  endStroke() {
    this.raw('S');
  }
  beginFill(rgb: number, alpha: number) {
    // La transparencia se resuelve mezclando con el blanco del papel
    if (alpha < 1) {
      const mix = (c: number) => Math.round(c * alpha + 255 * (1 - alpha));
      rgb = (mix((rgb >> 16) & 255) << 16) | (mix((rgb >> 8) & 255) << 8) | mix(rgb & 255);
    }
    this.raw(rgbOp(rgb, 'rg'));
  }
  closeRing() {
    this.raw('h');
  }
  endFill() {
    this.raw('f*');
  }
  text(text: string, a: number, b: number, c: number, d: number, e: number, f: number, rgb: number, bold: boolean, italic: boolean) {
    const k = 1 / (FS * CAP_RATIO);
    if (italic) {
      // Cursiva simulada con una cizalla
      c += a * 0.21;
      d += b * 0.21;
    }
    this.raw(`q ${n4(a * k)} ${n4(b * k)} ${n4(c * k)} ${n4(d * k)} ${n2(e)} ${n2(f)} cm`);
    // La negrita se simula trazando el contorno además de rellenar
    if (bold) this.raw(`${rgbOp(rgb, 'RG')} ${n4(FS * 0.035)} w`);
    this.flush();
    if (rgb !== this.textRgb) {
      this.doc.setTextColor((rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255);
      this.textRgb = rgb;
    }
    // jsPDF mide la y desde arriba: con y = alto de página el texto queda en el origen de la matriz
    this.doc.text(text, 0, this.pageH, bold ? { renderingMode: 'fillThenStroke' } : { renderingMode: 'fill' });
    this.raw('Q');
  }
  pushClip(x0: number, y0: number, x1: number, y1: number) {
    this.raw(`q ${n2(x0)} ${n2(y0)} ${n2(x1 - x0)} ${n2(y1 - y0)} re W n`);
  }
  popClip() {
    this.raw('Q 1 J 1 j');
  }
}
