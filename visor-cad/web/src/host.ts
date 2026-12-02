// Puente con el contenedor nativo. Dentro del APK habla con la actividad Android
// (window.AndroidHost); en un navegador normal usa un selector de archivos y descargas.

export interface FileRef {
  /** Identificador con el que se piden los bytes al contenedor (o un Blob en navegador). */
  id: string;
  name: string;
  size: number;
}

export interface RecentFile {
  uri: string;
  name: string;
  size: number;
  /** Fecha de última apertura (ms). */
  date: number;
}

export interface SaveResult {
  ok: boolean;
  /** Identificador del PDF exportado para abrir/compartir después. */
  token: string;
  /** Texto legible de dónde quedó guardado. */
  location: string;
  error?: string;
}

interface AndroidHost {
  pickFile(): void;
  getRecents(): string;
  openRecent(uri: string): void;
  removeRecent(uri: string): void;
  beginExport(name: string): string;
  appendExport(token: string, base64: string): boolean;
  finishExport(token: string): string;
  openExport(token: string): void;
  shareExport(token: string): void;
  saveExportAs(token: string): void;
  appVersion(): string;
  ready(): void;
}

export interface NativeCallbacks {
  fileReady(ref: FileRef): void;
  fileError(message: string): void;
  /** Devuelve true si la app consumió el gesto "atrás". */
  back(): boolean;
  exportSavedAs(location: string): void;
}

declare global {
  interface Window {
    AndroidHost?: AndroidHost;
    VisorNative?: {
      fileReady(json: string): void;
      fileError(message: string): void;
      back(): boolean;
      exportSavedAs(location: string): void;
    };
  }
}

const android = window.AndroidHost;
export const isAndroid = !!android;

const browserFiles = new Map<string, File>();
const browserExports = new Map<string, { url: string; name: string }>();
let callbacks: NativeCallbacks | null = null;
let seq = 0;

export function initHost(cb: NativeCallbacks) {
  callbacks = cb;
  window.VisorNative = {
    fileReady: (json) => {
      try {
        cb.fileReady(JSON.parse(json) as FileRef);
      } catch {
        cb.fileError('No se pudo abrir el archivo.');
      }
    },
    fileError: (m) => cb.fileError(m),
    back: () => cb.back(),
    exportSavedAs: (loc) => cb.exportSavedAs(loc)
  };
  android?.ready();
}

/** Registra un archivo local (navegador: selector, arrastrar y soltar). */
export function offerBrowserFile(file: File) {
  const id = 'b' + ++seq;
  browserFiles.set(id, file);
  callbacks?.fileReady({ id, name: file.name, size: file.size });
}

export function pickFile() {
  if (android) {
    android.pickFile();
    return;
  }
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.dwg,.dxf,.ifc';
  input.onchange = () => {
    const f = input.files?.[0];
    if (f) offerBrowserFile(f);
  };
  input.click();
}

/** Lee los bytes del archivo, informando del avance (0–1) cuando se conoce el tamaño. */
export async function readFile(ref: FileRef, onProgress?: (fraction: number) => void): Promise<ArrayBuffer> {
  const local = browserFiles.get(ref.id);
  if (local) {
    browserFiles.delete(ref.id);
    return local.arrayBuffer();
  }
  const res = await fetch('/__file/' + encodeURIComponent(ref.id));
  if (!res.ok) throw new Error('No se pudo leer el archivo (' + res.status + ').');
  const total = ref.size > 0 ? ref.size : Number(res.headers.get('Content-Length')) || 0;
  if (!res.body || !total || !onProgress) return res.arrayBuffer();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onProgress(Math.min(1, got / total));
  }
  const out = new Uint8Array(got);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out.buffer;
}

export function recents(): RecentFile[] {
  if (!android) return [];
  try {
    return JSON.parse(android.getRecents()) as RecentFile[];
  } catch {
    return [];
  }
}
export const openRecent = (uri: string) => android?.openRecent(uri);
export const removeRecent = (uri: string) => android?.removeRecent(uri);

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[]);
  return btoa(bin);
}

/** Guarda el PDF: en Android va directo a Descargas; en navegador se descarga. */
export async function savePdf(bytes: Uint8Array, name: string): Promise<SaveResult> {
  if (android) {
    const token = android.beginExport(name);
    if (!token) return { ok: false, token: '', location: '', error: 'No se pudo crear el archivo.' };
    // Se envía por trozos (múltiplos de 3 bytes) para no superar los límites del puente
    const CHUNK = 3 * 256 * 1024;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      if (!android.appendExport(token, toBase64(bytes.subarray(i, i + CHUNK)))) return { ok: false, token, location: '', error: 'No se pudo escribir el archivo.' };
      if (i % (CHUNK * 4) === 0) await new Promise((r) => setTimeout(r, 0));
    }
    try {
      const r = JSON.parse(android.finishExport(token)) as { ok: boolean; location?: string; error?: string };
      return { ok: r.ok, token, location: r.location || '', error: r.error };
    } catch {
      return { ok: false, token, location: '', error: 'Respuesta inválida al guardar.' };
    }
  }
  const token = 'e' + ++seq;
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
  browserExports.set(token, { url, name });
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  return { ok: true, token, location: 'Descargas del navegador' };
}

export function openExport(token: string) {
  if (android) android.openExport(token);
  else {
    const e = browserExports.get(token);
    if (e) window.open(e.url, '_blank');
  }
}
export function shareExport(token: string) {
  if (android) android.shareExport(token);
  else openExport(token);
}
export function saveExportAs(token: string) {
  if (android) android.saveExportAs(token);
  else {
    const e = browserExports.get(token);
    if (!e) return;
    const a = document.createElement('a');
    a.href = e.url;
    a.download = e.name;
    a.click();
  }
}

export function appVersion(): string {
  try {
    return android ? android.appVersion() : 'web';
  } catch {
    return '';
  }
}
