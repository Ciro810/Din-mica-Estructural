// Web Worker: abre el IFC con web-ifc, entrega la geometría y responde consultas de propiedades.
import { IfcAPI } from 'web-ifc';
import { elementProps, ifcTransferables, loadIfc } from './loader';
import type { IfcElementProps, IfcLoadResult } from './model';

export type IfcWorkerRequest = { type: 'load'; buffer: ArrayBuffer } | { type: 'props'; id: number; expressID: number };
export type IfcWorkerReply =
  | { type: 'progress'; stage: string; fraction?: number }
  | { type: 'done'; result: IfcLoadResult }
  | { type: 'error'; message: string }
  | { type: 'props'; id: number; props: IfcElementProps | null };

const ctx = self as unknown as { postMessage(msg: IfcWorkerReply, transfer?: Transferable[]): void; location: Location; onmessage: ((ev: MessageEvent<IfcWorkerRequest>) => void) | null };

let api: IfcAPI | null = null;
let modelID = -1;

ctx.onmessage = async (ev) => {
  const msg = ev.data;
  if (msg.type === 'load') {
    try {
      const base = ctx.location.href.replace(/[?#].*$/, '').replace(/\/[^/]*$/, '');
      ctx.postMessage({ type: 'progress', stage: 'Iniciando motor IFC…' });
      api = new IfcAPI();
      // Un solo hilo: la variante multihilo exige aislamiento de origen que un WebView no ofrece
      await api.Init((path: string) => `${base}/${path}`, true);
      api.SetLogLevel(4);
      const out = loadIfc(api, new Uint8Array(msg.buffer), (stage, fraction) => ctx.postMessage({ type: 'progress', stage, fraction }));
      modelID = out.modelID;
      ctx.postMessage({ type: 'done', result: out.result }, ifcTransferables(out.result));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.postMessage({ type: 'error', message: /memory|alloc|abort/i.test(message) ? 'El modelo es demasiado grande para la memoria disponible.' : message });
    }
  } else if (msg.type === 'props') {
    let props: IfcElementProps | null = null;
    try {
      if (api && modelID >= 0) props = await elementProps(api, modelID, msg.expressID);
    } catch {
      props = null;
    }
    ctx.postMessage({ type: 'props', id: msg.id, props });
  }
};
