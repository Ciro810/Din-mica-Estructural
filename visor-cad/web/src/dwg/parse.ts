// Lectura de un archivo DWG/DXF con libredwg-web y construcción de la escena.
import { Dwg_File_Type, LibreDwg } from '@mlightcad/libredwg-web';
import { buildDrawing } from './builder';
import type { Drawing } from './scene';

let lib: Promise<LibreDwg> | null = null;

/** `wasmDir` es la carpeta (sin barra final) donde está libredwg-web.wasm; omitir en Node. */
export function initLibreDwg(wasmDir?: string): Promise<LibreDwg> {
  if (!lib) lib = LibreDwg.create(wasmDir);
  return lib;
}

/** Distingue DXF (texto o binario) de DWG mirando la cabecera. */
export function isDxf(bytes: Uint8Array, name: string): boolean {
  const head = String.fromCharCode(...bytes.subarray(0, 22));
  if (/^AC10\d\d/.test(head)) return false; // firma DWG "AC10xx"
  if (head.startsWith('AutoCAD Binary DXF')) return true;
  if (/\.dxf$/i.test(name)) return true;
  // DXF de texto: empieza con el par de grupo "0 / SECTION" (o comentarios 999)
  const text = new TextDecoder('latin1').decode(bytes.subarray(0, 256));
  return /^\s*(0\s*\r?\n\s*SECTION|999\s*\r?\n)/.test(text);
}

export type Progress = (stage: string) => void;

export async function parseDrawing(buffer: ArrayBuffer, name: string, wasmDir?: string, progress?: Progress): Promise<Drawing> {
  progress?.('Iniciando motor DWG…');
  const libredwg = await initLibreDwg(wasmDir);
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 16) throw new Error('El archivo está vacío o incompleto.');
  const dxf = isDxf(bytes, name);
  progress?.(dxf ? 'Leyendo DXF…' : 'Leyendo DWG…');
  const data = libredwg.dwg_read_data(buffer, dxf ? Dwg_File_Type.DXF : Dwg_File_Type.DWG);
  if (!data) throw new Error('No se pudo leer el archivo: formato no reconocido o versión no soportada.');
  let db: unknown;
  try {
    progress?.('Interpretando entidades…');
    db = libredwg.convert(data);
  } finally {
    try {
      libredwg.dwg_free(data);
    } catch {
      /* la memoria se recupera al cerrar el worker */
    }
  }
  progress?.('Generando geometría…');
  const drawing = buildDrawing(db);
  if (drawing.spaces.every((s) => s.count === 0 && s.viewports.length === 0)) {
    throw new Error('El archivo no contiene entidades que se puedan mostrar.');
  }
  return drawing;
}
