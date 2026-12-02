// Web Worker: lee el DWG/DXF y devuelve la escena lista para pintar.
import { parseDrawing } from './parse';
import { drawingTransferables } from './scene';

export interface DwgWorkerRequest {
  buffer: ArrayBuffer;
  name: string;
}
export type DwgWorkerReply =
  | { type: 'progress'; stage: string }
  | { type: 'done'; drawing: import('./scene').Drawing }
  | { type: 'error'; message: string };

const ctx = self as unknown as { postMessage(msg: DwgWorkerReply, transfer?: Transferable[]): void; location: Location; onmessage: ((ev: MessageEvent<DwgWorkerRequest>) => void) | null };

// libredwg escribe avisos de decodificación por consola; no aportan nada al usuario
console.warn = () => {};

ctx.onmessage = async (ev) => {
  const { buffer, name } = ev.data;
  try {
    const base = ctx.location.href.replace(/[?#].*$/, '').replace(/\/[^/]*$/, '');
    const drawing = await parseDrawing(buffer, name, base, (stage) => ctx.postMessage({ type: 'progress', stage }));
    ctx.postMessage({ type: 'done', drawing }, drawingTransferables(drawing));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.postMessage({ type: 'error', message: /memory|alloc/i.test(message) ? 'El archivo es demasiado grande para la memoria disponible.' : message });
  }
};
