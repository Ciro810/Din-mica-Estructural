// Controlador de la aplicación: pantalla de inicio, apertura de archivos y paneles
// de los visores 2D (DWG/DXF) y 3D (IFC).
import { FG } from './dwg/aci';
import type { Drawing } from './dwg/scene';
import { UNIT_INFO } from './dwg/scene';
import { FONT_FAMILY, MeasureInfo, View2D } from './dwg/view2d';
import type { DwgWorkerReply } from './dwg/worker';
import * as host from './host';
import type { IfcElementProps, IfcLoadResult } from './ifc/model';
import { friendlyTypeName, prettyIfcName } from './ifc/model';
import { View3D, ViewName } from './ifc/view3d';
import type { IfcWorkerReply } from './ifc/worker';
import type { ColorMode } from './dwg/paint';
import { exportDwgPdf } from './pdf/dwg-pdf';
import { exportIfcPdf } from './pdf/ifc-pdf';
import { PAPERS } from './pdf/pdfdoc';
import { $, fmtBytes, fmtNum, h, icon } from './ui/dom';
import { alertDialog, busy, closeSheet, field, initWidgets, isSheetOpen, openSheet, segmented, select, textInput, toast, toggle } from './ui/widgets';

type Mode = 'home' | 'dwg' | 'ifc';

let mode: Mode = 'home';
let fileName = '';
let fileSize = 0;
let loadSeq = 0;

let drawing: Drawing | null = null;
let view2d: View2D | null = null;

let view3d: View3D | null = null;
let ifcWorker: Worker | null = null;
let ifcResult: IfcLoadResult | null = null;
let propSeq = 0;
const propWaiters = new Map<number, (p: IfcElementProps | null) => void>();

// ───────────── preferencias ─────────────

interface Prefs {
  paper: string;
  orientation: 'auto' | 'portrait' | 'landscape';
  colorMode: ColorMode;
  lineweights: boolean;
  margin: number;
  footer: boolean;
  dpi: number;
  header: boolean;
}
const DEFAULT_PREFS: Prefs = { paper: 'a3', orientation: 'auto', colorMode: 'mono', lineweights: true, margin: 5, footer: false, dpi: 200, header: true };
function loadPrefs(): Prefs {
  try {
    return { ...DEFAULT_PREFS, ...(JSON.parse(localStorage.getItem('visor.prefs') || '{}') as Partial<Prefs>) };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}
const prefs = loadPrefs();
function savePrefs() {
  try {
    localStorage.setItem('visor.prefs', JSON.stringify(prefs));
  } catch {
    /* almacenamiento no disponible */
  }
}

// ───────────── utilidades ─────────────

const LOGO =
  '<svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke-linejoin="round" stroke-linecap="round">' +
  '<path d="M12 2.5l8.5 4.75v9.5L12 21.5l-8.5-4.75v-9.5L12 2.5z" fill="rgba(245,165,36,.14)" stroke="#f5a524" stroke-width="1.6"/>' +
  '<path d="M3.5 7.25L12 12l8.5-4.75M12 12v9.5" stroke="#f5a524" stroke-width="1.6"/>' +
  '<path d="M14.6 13.6v5.2M17.4 12v5.2" stroke="#f5a524" stroke-width="1.1" opacity=".75"/></svg>';

const baseName = (n: string) => n.replace(/\.[^.]+$/, '');
const safeFile = (n: string) => n.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim() || 'plano';
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const unitInfo = () => UNIT_INFO[drawing?.units ?? 0] || UNIT_INFO[0];

function setTitle(title: string, sub: string) {
  $('#doc-title').textContent = title;
  $('#doc-sub').textContent = sub;
}

function showHint(text: string, ms = 4500) {
  const el = $('#hint');
  el.textContent = text;
  el.hidden = false;
  window.setTimeout(() => (el.hidden = true), ms);
}

// ───────────── inicio ─────────────

function renderHome() {
  const home = $('#home');
  const list = host.recents();
  const hero = h(
    'div',
    { class: 'hero' },
    h('h1', null, 'Planos y modelos en tu teléfono'),
    h('p', null, 'Abre archivos DWG, DXF e IFC, mide, filtra capas y exporta a PDF sin conexión.'),
    h('button', { class: 'btn primary block', id: 'btn-open', onclick: () => host.pickFile() }, icon('folder'), 'Abrir archivo'),
    h('div', { class: 'chips' }, h('span', { class: 'chip' }, 'DWG'), h('span', { class: 'chip' }, 'DXF'), h('span', { class: 'chip' }, 'IFC'), h('span', { class: 'chip' }, '→ PDF'))
  );
  const inner = h('div', { class: 'home-inner' }, hero);
  if (list.length) {
    inner.append(h('div', { class: 'section-title' }, 'Recientes'));
    const ul = h('div', { class: 'list' });
    for (const r of list) {
      const ext = (r.name.split('.').pop() || '').toUpperCase().slice(0, 4);
      const when = new Date(r.date).toLocaleDateString('es', { day: 'numeric', month: 'short' });
      const item = h(
        'div',
        { class: 'list-item', role: 'button', tabindex: 0, onclick: () => host.openRecent(r.uri) },
        h('div', { class: 'badge' + (ext === 'IFC' ? ' ifc' : '') }, ext),
        h('div', { class: 'list-main' }, h('b', null, r.name), h('small', null, [fmtBytes(r.size), when].filter(Boolean).join(' · '))),
        h(
          'button',
          {
            class: 'icon-btn',
            'aria-label': 'Quitar de recientes',
            onclick: (ev: Event) => {
              ev.stopPropagation();
              host.removeRecent(r.uri);
              renderHome();
            }
          },
          icon('close', 18)
        )
      );
      ul.append(item);
    }
    inner.append(ul);
  }
  inner.append(
    h('p', { class: 'note' }, h('b', null, 'Privado: '), 'los archivos se procesan en el dispositivo; la aplicación no usa Internet.'),
    h('p', { class: 'note' }, 'Los PDF de planos son vectoriales: se pueden ampliar e imprimir sin perder nitidez.')
  );
  home.replaceChildren(inner);
}

function showHome() {
  mode = 'home';
  $('#home').hidden = false;
  $('#viewer').hidden = true;
  $('#toolbar').hidden = true;
  $('#btn-back').hidden = true;
  $('#btn-info').hidden = true;
  $('#appbar-mark').hidden = false;
  setTitle('Visor CAD', 'IFC · DWG · DXF → PDF');
  renderHome();
}

function showViewer(m: Mode) {
  mode = m;
  $('#home').hidden = true;
  $('#viewer').hidden = false;
  $('#toolbar').hidden = false;
  $('#btn-back').hidden = false;
  $('#btn-info').hidden = false;
  $('#appbar-mark').hidden = true;
  $('#measure-bar').hidden = true;
  $('#hint').hidden = true;
}

function closeDocument() {
  loadSeq++;
  closeSheet();
  view2d?.destroy();
  view2d = null;
  drawing = null;
  view3d?.dispose();
  view3d = null;
  ifcWorker?.terminate();
  ifcWorker = null;
  ifcResult = null;
  propWaiters.clear();
  $('#viewport').replaceChildren();
  $('#viewport').className = '';
  $('#fabs').replaceChildren();
}

// ───────────── apertura ─────────────

function detectKind(name: string, data: ArrayBuffer): 'dwg' | 'ifc' {
  const head = new TextDecoder('latin1').decode(new Uint8Array(data, 0, Math.min(64, data.byteLength)));
  if (/^ISO-10303-21/.test(head.trimStart())) return 'ifc';
  if (/^AC1\d\.?\d/.test(head) || head.startsWith('AutoCAD Binary DXF')) return 'dwg';
  if (head.startsWith('PK')) throw new Error('Los archivos comprimidos (IFCZIP) no son compatibles. Descomprime el archivo y abre el .ifc.');
  if (/\.ifc$/i.test(name)) return 'ifc';
  if (/\.(dwg|dxf)$/i.test(name)) return 'dwg';
  if (/\.ifcxml$/i.test(name)) throw new Error('El formato IFCXML no es compatible; exporta el modelo como .ifc (STEP).');
  if (/^\s*(0\s*\r?\n\s*SECTION|999\s*\r?\n)/.test(head)) return 'dwg';
  throw new Error('Formato no compatible. Abre archivos .dwg, .dxf o .ifc.');
}

async function openRef(ref: host.FileRef) {
  closeDocument();
  showHome();
  const seq = loadSeq;
  fileName = ref.name || 'archivo';
  fileSize = ref.size;
  busy('Leyendo archivo…', ref.size > 2e6 ? 0 : undefined);
  try {
    const data = await host.readFile(ref, ref.size > 2e6 ? (f) => busy('Leyendo archivo…', f) : undefined);
    if (seq !== loadSeq) return;
    if (!fileSize) fileSize = data.byteLength;
    const kind = detectKind(fileName, data);
    if (kind === 'dwg') await loadDwg(data, seq);
    else await loadIfc(data, seq);
  } catch (e) {
    if (seq !== loadSeq) return;
    busy(null);
    closeDocument();
    showHome();
    alertDialog('No se pudo abrir el archivo', errText(e));
  }
}

function runDwgWorker(data: ArrayBuffer): Promise<Drawing> {
  const worker = new Worker('dwg-worker.js');
  return new Promise<Drawing>((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent<DwgWorkerReply>) => {
      const m = ev.data;
      if (m.type === 'progress') busy(m.stage);
      else if (m.type === 'done') resolve(m.drawing);
      else reject(new Error(m.message));
    };
    worker.onerror = (ev) => reject(new Error('El lector de DWG se detuvo: ' + (ev.message || 'memoria insuficiente o archivo dañado.')));
    worker.postMessage({ buffer: data, name: fileName }, [data]);
  }).finally(() => worker.terminate());
}

async function loadDwg(data: ArrayBuffer, seq: number) {
  busy('Iniciando motor DWG…');
  const d = await runDwgWorker(data);
  if (seq !== loadSeq) return;
  drawing = d;
  showViewer('dwg');
  const view = new View2D($('#viewport'));
  view2d = view;
  view.onMeasure = updateMeasureBar;
  view.onFirstPaint = () => busy(null);
  view.setDrawing(d);
  updateDwgTitle();
  buildDwgToolbar();
  buildFabs();
  // Por si el primer cuadro tarda (dibujos enormes) no se deja el indicador para siempre
  window.setTimeout(() => seq === loadSeq && busy(null), 4000);
  if (d.warnings.length) toast('Algunas entidades no se pudieron representar (ver ⓘ)');
}

function updateDwgTitle() {
  if (!drawing || !view2d) return;
  const sp = view2d.space;
  const u = unitInfo();
  setTitle(fileName, [sp?.name, `${drawing.entityCount.toLocaleString('es')} entidades`, drawing.units ? u.name : null].filter(Boolean).join(' · '));
}

async function loadIfc(data: ArrayBuffer, seq: number) {
  busy('Iniciando motor IFC…');
  const worker = new Worker('ifc-worker.js');
  ifcWorker = worker;
  const result = await new Promise<IfcLoadResult>((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent<IfcWorkerReply>) => {
      const m = ev.data;
      if (m.type === 'progress') busy(m.stage, m.fraction);
      else if (m.type === 'done') resolve(m.result);
      else if (m.type === 'error') reject(new Error(m.message));
      else if (m.type === 'props') {
        propWaiters.get(m.id)?.(m.props);
        propWaiters.delete(m.id);
      }
    };
    worker.onerror = (ev) => reject(new Error('El lector de IFC se detuvo: ' + (ev.message || 'memoria insuficiente o archivo dañado.')));
    worker.postMessage({ type: 'load', buffer: data }, [data]);
  });
  if (seq !== loadSeq) return;
  ifcResult = result;
  showViewer('ifc');
  busy('Preparando vista 3D…');
  await new Promise((r) => setTimeout(r, 30));
  let view: View3D;
  try {
    view = new View3D($('#viewport'));
  } catch (e) {
    throw new Error('Este dispositivo no pudo iniciar los gráficos 3D (WebGL). ' + errText(e));
  }
  view3d = view;
  view.onPick = (id) => (id === null ? isSheetOpen() && closeSheet() : void showProps(id));
  view.onContextLost = () => toast('El sistema liberó la memoria gráfica; vuelve a abrir el modelo.', 6000);
  view.setModel(result);
  const i = result.info;
  setTitle(fileName, [i.schema, `${i.elementCount.toLocaleString('es')} elementos`, i.project].filter(Boolean).join(' · '));
  buildIfcToolbar();
  buildFabs();
  busy(null);
  showHint('Toca un elemento para ver sus propiedades');
}

// ───────────── barras ─────────────

function tool(iconName: string, label: string, onClick: () => void, cls = ''): HTMLButtonElement {
  return h('button', { class: 'tool ' + cls, onclick: onClick }, icon(iconName), h('span', null, label));
}

function buildFabs() {
  $('#fabs').replaceChildren(h('button', { class: 'fab', 'aria-label': 'Encuadrar todo', onclick: () => (mode === 'dwg' ? view2d?.fit() : view3d?.fit()) }, icon('fit')));
}

function buildDwgToolbar() {
  const bar = $('#toolbar');
  const items: HTMLElement[] = [tool('layers', 'Capas', layersSheet)];
  if (drawing && drawing.spaces.length > 1) items.push(tool('sheet', 'Espacios', spacesSheet));
  items.push(tool('ruler', 'Medir', toggleMeasure, 'tool-measure'), tool('sliders', 'Vista', dwgViewSheet), tool('pdf', 'PDF', dwgPdfSheet, 'accent'));
  bar.replaceChildren(...items);
}

function buildIfcToolbar() {
  $('#toolbar').replaceChildren(tool('cube', 'Clases', classesSheet), tool('axes', 'Vistas', viewsSheet), tool('section', 'Corte', sectionSheet), tool('sliders', 'Aspecto', ifcLookSheet), tool('pdf', 'PDF', ifcPdfSheet, 'accent'));
}

// ───────────── paneles DWG ─────────────

function layersSheet() {
  const view = view2d;
  const d = drawing;
  if (!view || !d) return;
  const rows = h('div', { class: 'rows' });
  const order = d.layers.map((l, i) => ({ l, i })).filter((x) => x.l.count > 0);
  order.sort((a, b) => a.l.name.localeCompare(b.l.name, 'es', { numeric: true }));
  const inputs: HTMLInputElement[] = [];
  for (const { l, i } of order) {
    const sw = h('input', { type: 'checkbox', class: 'switch', 'aria-label': 'Mostrar capa ' + l.name });
    sw.checked = view.layers[i];
    sw.addEventListener('change', () => view.setLayerVisible(i, sw.checked));
    inputs.push(sw);
    const color = l.color === FG ? (view.isLight ? '#000' : '#fff') : '#' + l.color.toString(16).padStart(6, '0');
    const notes = [`${l.count.toLocaleString('es')} objetos`, l.frozen ? 'inutilizada' : l.off ? 'apagada en el archivo' : null, l.plot ? null : 'no se imprime'].filter(Boolean).join(' · ');
    rows.append(h('label', { class: 'row' }, h('span', { class: 'swatch', style: `background:${color}` }), h('span', { class: 'row-main' }, h('b', null, l.name), h('small', null, notes)), sw));
  }
  const empty = d.layers.length - order.length;
  const setAll = (v: boolean) => {
    view.setAllLayers(v);
    inputs.forEach((s) => (s.checked = v));
  };
  openSheet(`Capas (${order.length})`, [rows, empty > 0 ? h('p', { class: 'note' }, `${empty} capas sin objetos no se muestran.`) : null].filter(Boolean) as Node[], {
    actions: [h('button', { class: 'link-btn', onclick: () => setAll(true) }, 'Todas'), h('button', { class: 'link-btn', onclick: () => setAll(false) }, 'Ninguna')]
  });
}

function spacesSheet() {
  const view = view2d;
  const d = drawing;
  if (!view || !d) return;
  const rows = h('div', { class: 'rows' });
  d.spaces.forEach((s, i) => {
    rows.append(
      h(
        'button',
        {
          class: 'row choice' + (i === view.currentSpaceIndex ? ' current' : ''),
          style: 'width:100%;text-align:left',
          onclick: () => {
            view.setSpace(i);
            updateDwgTitle();
            closeSheet();
          }
        },
        icon(s.isModel ? 'cube' : 'sheet'),
        h('span', { class: 'row-main' }, h('b', null, s.name), h('small', null, s.isModel ? 'Espacio modelo' : `Presentación · ${s.viewports.length} ventana(s)`)),
        i === view.currentSpaceIndex ? icon('check') : null
      )
    );
  });
  openSheet('Espacios', [rows]);
}

function toggleMeasure() {
  const view = view2d;
  if (!view) return;
  const on = !view.isMeasuring;
  view.setMeasuring(on);
  $('#toolbar .tool-measure')?.classList.toggle('active', on);
  $('#measure-bar').hidden = !on;
  if (on) updateMeasureBar(null);
}

function updateMeasureBar(info: MeasureInfo | null) {
  const bar = $('#measure-bar');
  if (!view2d?.isMeasuring) {
    bar.hidden = true;
    return;
  }
  const u = unitInfo();
  let main = 'Toca el primer punto';
  let sub = 'Se ajusta a los vértices cercanos';
  if (info) {
    if (info.points === 1) {
      main = 'Toca el siguiente punto';
      sub = `X ${fmtNum(info.x)}   Y ${fmtNum(info.y)}`;
    } else {
      const meters = u.mm > 0 && u.mm !== 1000 ? ` (${fmtNum((info.total * u.mm) / 1000)} m)` : '';
      main = `${fmtNum(info.total)} ${u.abbr}${meters}`;
      const parts = [`ΔX ${fmtNum(Math.abs(info.dx))}`, `ΔY ${fmtNum(Math.abs(info.dy))}`];
      if (info.points > 2) parts.unshift(`Tramo ${fmtNum(info.last)}`);
      if (info.area > 0) {
        const m2 = u.mm > 0 ? ` = ${fmtNum((info.area * u.mm * u.mm) / 1e6)} m²` : '';
        parts.push(`Área ${fmtNum(info.area)} ${u.abbr}²${u.mm !== 1000 ? m2 : ''}`);
      }
      sub = parts.join('   ');
    }
  }
  bar.replaceChildren(
    h('div', { class: 'measure-values' }, h('b', null, main), h('small', null, sub)),
    h('button', { class: 'icon-btn', 'aria-label': 'Deshacer punto', onclick: () => view2d?.undoMeasure() }, icon('undo')),
    h('button', { class: 'icon-btn', 'aria-label': 'Borrar medición', onclick: () => view2d?.clearMeasure() }, icon('trash')),
    h('button', { class: 'icon-btn', 'aria-label': 'Terminar medición', onclick: toggleMeasure }, icon('close'))
  );
  bar.hidden = false;
}

function dwgViewSheet() {
  const view = view2d;
  if (!view) return;
  openSheet('Vista', [
    toggle('Fondo claro', view.isLight, (v) => view.setLight(v), 'Muestra el plano como en papel'),
    toggle('Grosores de línea', view.lineweights, (v) => view.setLineweights(v), 'Dibuja el grosor asignado a cada línea'),
    h(
      'div',
      { class: 'btn-row' },
      h('button', { class: 'btn', onclick: () => view.zoomBy(1 / 1.6) }, icon('minus'), 'Alejar'),
      h('button', { class: 'btn', onclick: () => view.zoomBy(1.6) }, icon('plus'), 'Acercar'),
      h('button', { class: 'btn', onclick: () => view.fit() }, icon('fit'), 'Todo')
    )
  ]);
}

const SCALES = [1, 2, 5, 10, 20, 25, 50, 75, 100, 125, 150, 200, 250, 500, 1000, 2000, 5000];

function dwgPdfSheet() {
  const view = view2d;
  const d = drawing;
  if (!view || !d) return;
  const sp = view.space;
  if (!sp) return;
  const st = {
    area: 'extents' as 'extents' | 'view',
    scale: 'fit' as 'fit' | number,
    unitMm: unitInfo().mm || 1,
    name: safeFile(baseName(fileName) + (d.spaces.length > 1 ? ' - ' + sp.name : ''))
  };
  const unitField = field(
    'Unidad del dibujo',
    select(
      [
        { value: 1, label: 'Milímetros' },
        { value: 10, label: 'Centímetros' },
        { value: 1000, label: 'Metros' },
        { value: 25.4, label: 'Pulgadas' },
        { value: 304.8, label: 'Pies' }
      ],
      st.unitMm,
      (v) => (st.unitMm = v)
    ),
    'Necesaria para trazar a una escala exacta.'
  );
  unitField.hidden = true;
  const body: Node[] = [
    h(
      'div',
      { class: 'grid-2' },
      field('Papel', select(PAPERS.map((p) => ({ value: p.id, label: `${p.name} (${Math.round(p.w)}×${Math.round(p.h)})` })), prefs.paper, (v) => ((prefs.paper = v), savePrefs()))),
      field(
        'Escala',
        select<'fit' | number>([{ value: 'fit', label: 'Ajustar a la hoja' }, ...SCALES.map((s) => ({ value: s, label: `1:${s}` }))], st.scale, (v) => {
          st.scale = v;
          unitField.hidden = v === 'fit';
        })
      )
    ),
    unitField,
    field(
      'Orientación',
      segmented(
        [
          { value: 'auto', label: 'Automática' },
          { value: 'portrait', label: 'Vertical' },
          { value: 'landscape', label: 'Horizontal' }
        ],
        prefs.orientation,
        (v) => ((prefs.orientation = v as Prefs['orientation']), savePrefs())
      )
    ),
    field(
      'Zona a exportar',
      segmented(
        [
          { value: 'extents', label: 'Todo el dibujo' },
          { value: 'view', label: 'Lo que veo ahora' }
        ],
        st.area,
        (v) => (st.area = v as 'extents' | 'view')
      )
    ),
    field(
      'Color',
      segmented(
        [
          { value: 'mono', label: 'Negro' },
          { value: 'color', label: 'Color' },
          { value: 'gray', label: 'Grises' }
        ],
        prefs.colorMode,
        (v) => ((prefs.colorMode = v as ColorMode), savePrefs())
      )
    ),
    h(
      'div',
      { class: 'grid-2' },
      field(
        'Margen',
        select(
          [0, 5, 10, 15, 20].map((m) => ({ value: m, label: m === 0 ? 'Sin margen' : `${m} mm` })),
          prefs.margin,
          (v) => ((prefs.margin = v), savePrefs())
        )
      ),
      field(
        'Nombre',
        textInput(st.name, (v) => (st.name = v), 'plano')
      )
    ),
    toggle('Grosores de línea', prefs.lineweights, (v) => ((prefs.lineweights = v), savePrefs()), 'Usa los grosores del dibujo; si no, línea fina uniforme'),
    toggle('Pie con nombre, escala y fecha', prefs.footer, (v) => ((prefs.footer = v), savePrefs())),
    h(
      'button',
      {
        class: 'btn primary block',
        id: 'btn-export',
        onclick: () => {
          const area = st.area === 'view' ? view.visibleRect() : view.spaceExtents();
          if (!area) {
            toast('No hay nada que exportar');
            return;
          }
          void exportDwg(area, st.scale, st.unitMm, st.name);
        }
      },
      icon('pdf'),
      'Exportar PDF'
    )
  ];
  openSheet('Exportar a PDF', body);
}

async function exportDwg(area: [number, number, number, number], scale: 'fit' | number, unitMm: number, name: string) {
  const view = view2d;
  const d = drawing;
  if (!view || !d) return;
  closeSheet();
  busy('Generando PDF…');
  await new Promise((r) => setTimeout(r, 40));
  try {
    const paper = PAPERS.find((p) => p.id === prefs.paper) || PAPERS[1];
    const fileOut = safeFile(name || baseName(fileName)) + '.pdf';
    const date = new Date().toLocaleDateString('es');
    let footer: string | undefined;
    if (prefs.footer) footer = [fileName, view.space?.name, scale === 'fit' ? null : `Escala 1:${scale}`, date].filter(Boolean).join('  ·  ');
    const res = await exportDwgPdf(
      d,
      view.currentSpaceIndex,
      { paper, orientation: prefs.orientation, area, scale, unitMm, colorMode: prefs.colorMode, marginMm: prefs.margin, lineweights: prefs.lineweights, layerVisible: view.layers, footer, title: baseName(fileOut) },
      (m) => busy(m)
    );
    busy('Guardando…');
    const saved = await host.savePdf(res.bytes, fileOut);
    busy(null);
    if (!saved.ok) throw new Error(saved.error || 'No se pudo guardar el PDF.');
    const notes: string[] = [`${paper.name} ${res.pageWidthMm > res.pageHeightMm ? 'horizontal' : 'vertical'}`, fmtBytes(res.bytes.length), 'vectorial'];
    exportResultSheet(saved, fileOut, notes, res.clipped ? 'A esa escala el dibujo no cabe en la hoja y quedó recortado. Usa un papel mayor, otra escala o «Ajustar a la hoja».' : undefined);
  } catch (e) {
    busy(null);
    alertDialog('No se pudo exportar', errText(e));
  }
}

function exportResultSheet(saved: host.SaveResult, name: string, notes: string[], warning?: string) {
  const loc = h('small', { id: 'export-location' }, saved.location);
  openSheet('PDF listo', [
    h('div', { class: 'result-ok' }, h('div', { class: 'tick' }, icon('check')), h('div', null, h('b', null, name), h('small', null, notes.join(' · ')), h('br'), loc)),
    warning ? h('div', { class: 'warn' }, warning) : null,
    h(
      'div',
      { class: 'btn-row' },
      h('button', { class: 'btn primary', id: 'btn-open-pdf', onclick: () => host.openExport(saved.token) }, icon('open'), 'Abrir'),
      h('button', { class: 'btn', onclick: () => host.shareExport(saved.token) }, icon('share'), 'Compartir')
    ),
    host.isAndroid ? h('button', { class: 'btn ghost block', onclick: () => host.saveExportAs(saved.token) }, icon('save'), 'Guardar copia en otra carpeta…') : null
  ].filter(Boolean) as Node[]);
}

// ───────────── paneles IFC ─────────────

function classesSheet() {
  const view = view3d;
  if (!view) return;
  const rows = h('div', { class: 'rows' });
  const inputs: HTMLInputElement[] = [];
  for (const t of view.types) {
    const sw = h('input', { type: 'checkbox', class: 'switch', 'aria-label': 'Mostrar ' + t.label });
    sw.checked = t.visible;
    sw.addEventListener('change', () => view.setTypeVisible(t.type, sw.checked));
    inputs.push(sw);
    rows.append(h('label', { class: 'row' }, h('span', { class: 'row-main' }, h('b', null, t.label), h('small', null, `${prettyIfcName(t.typeName)} · ${t.count.toLocaleString('es')}`)), sw));
  }
  const setAll = (v: boolean) => {
    view.setAllTypes(v);
    inputs.forEach((s) => (s.checked = v));
  };
  openSheet(`Clases (${view.types.length})`, [rows], {
    dim: false,
    actions: [h('button', { class: 'link-btn', onclick: () => setAll(true) }, 'Todas'), h('button', { class: 'link-btn', onclick: () => setAll(false) }, 'Ninguna')]
  });
}

function viewsSheet() {
  const view = view3d;
  if (!view) return;
  const names: [ViewName, string][] = [
    ['iso', 'Isométrica'],
    ['top', 'Planta'],
    ['front', 'Frente'],
    ['back', 'Atrás'],
    ['left', 'Izquierda'],
    ['right', 'Derecha']
  ];
  openSheet(
    'Vistas',
    [
      h('div', { class: 'btn-grid' }, ...names.map(([n, label]) => h('button', { class: 'btn', onclick: () => view.setView(n) }, label))),
      toggle('Proyección ortogonal', view.isOrtho, (v) => view.setOrtho(v), 'Sin perspectiva, como en un plano'),
      h('button', { class: 'btn ghost block', onclick: () => view.fit() }, icon('fit'), 'Encuadrar todo')
    ],
    { dim: false }
  );
}

function sectionSheet() {
  const view = view3d;
  if (!view) return;
  const [lo, hi] = view.heightRange;
  const span = Math.max(hi - lo, 0.01);
  const start = view.section ?? lo + span * 0.6;
  const slider = h('input', { type: 'range', min: String(lo), max: String(hi), step: String(span / 400), 'aria-label': 'Altura del corte' });
  slider.value = String(start);
  const label = h('div', { class: 'field-hint' });
  const paint = () => {
    const y = Number(slider.value);
    label.textContent = `Altura del corte: ${fmtNum(y, 2)} m (se oculta lo que queda por encima)`;
  };
  const sw = h('input', { type: 'checkbox', class: 'switch' });
  sw.checked = view.section !== null;
  const apply = () => {
    view.setSection(sw.checked ? Number(slider.value) : null);
    paint();
  };
  sw.addEventListener('change', apply);
  slider.addEventListener('input', () => {
    sw.checked = true;
    apply();
  });
  paint();
  const body: Node[] = [h('label', { class: 'toggle-row' }, h('span', { class: 'toggle-text' }, h('span', null, 'Corte horizontal'), h('small', null, 'Para ver el interior o una planta')), sw), slider, label];
  const storeys = view.info?.storeys || [];
  if (storeys.length) {
    body.push(h('div', { class: 'field-label' }, 'Cortar sobre un nivel'));
    const rows = h('div', { class: 'rows' });
    for (const s of storeys) {
      rows.append(
        h(
          'button',
          {
            class: 'row choice',
            style: 'width:100%;text-align:left',
            onclick: () => {
              slider.value = String(Math.min(hi, s.y + 1.2));
              sw.checked = true;
              apply();
            }
          },
          h('span', { class: 'row-main' }, h('b', null, s.name), h('small', null, `Cota ${fmtNum(s.elevation, 2)} m`))
        )
      );
    }
    body.push(rows);
  }
  body.push(
    h(
      'button',
      {
        class: 'btn ghost block',
        onclick: () => {
          view.setOrtho(true);
          view.setView('top');
        }
      },
      'Ver en planta'
    )
  );
  openSheet('Corte', body, { dim: false });
}

function ifcLookSheet() {
  const view = view3d;
  if (!view) return;
  openSheet(
    'Aspecto',
    [toggle('Aristas', view.edgesVisible, (v) => view.setEdges(v), 'Resalta los bordes de los elementos'), toggle('Fondo claro', view.isLight, (v) => view.setLight(v))],
    { dim: false }
  );
}

async function showProps(expressID: number) {
  const worker = ifcWorker;
  if (!worker) return;
  const id = ++propSeq;
  const props = await new Promise<IfcElementProps | null>((resolve) => {
    propWaiters.set(id, resolve);
    worker.postMessage({ type: 'props', id, expressID });
    window.setTimeout(() => propWaiters.has(id) && (propWaiters.delete(id), resolve(null)), 8000);
  });
  if (id !== propSeq || !view3d) return;
  if (!props) {
    toast('No se pudieron leer las propiedades');
    return;
  }
  const body: Node[] = [];
  for (const g of props.groups) {
    body.push(h('div', { class: 'group-title' }, g.name));
    const dl = h('dl', { class: 'kv' });
    for (const p of g.props) dl.append(h('dt', null, p.name), h('dd', null, p.value || '—'));
    body.push(dl);
  }
  openSheet(friendlyTypeName(props.type) + (props.name ? ' · ' + props.name : ''), body, { dim: false, onClose: () => view3d?.select(null) });
}

function ifcPdfSheet() {
  const view = view3d;
  if (!view) return;
  const st = { name: safeFile(baseName(fileName)), fitAll: true };
  openSheet('Exportar vista a PDF', [
    h(
      'div',
      { class: 'grid-2' },
      field('Papel', select(PAPERS.map((p) => ({ value: p.id, label: `${p.name} (${Math.round(p.w)}×${Math.round(p.h)})` })), prefs.paper, (v) => ((prefs.paper = v), savePrefs()))),
      field(
        'Calidad',
        select(
          [
            { value: 150, label: 'Normal (150 ppp)' },
            { value: 200, label: 'Alta (200 ppp)' },
            { value: 300, label: 'Máxima (300 ppp)' }
          ],
          prefs.dpi,
          (v) => ((prefs.dpi = v), savePrefs())
        )
      )
    ),
    field(
      'Orientación',
      segmented(
        [
          { value: 'landscape', label: 'Horizontal' },
          { value: 'portrait', label: 'Vertical' }
        ],
        prefs.orientation === 'portrait' ? 'portrait' : 'landscape',
        (v) => ((prefs.orientation = v as Prefs['orientation']), savePrefs())
      )
    ),
    field(
      'Encuadre',
      segmented(
        [
          { value: 'all', label: 'Todo el modelo' },
          { value: 'view', label: 'Lo que veo ahora' }
        ],
        'all',
        (v) => (st.fitAll = v === 'all')
      )
    ),
    field(
      'Nombre',
      textInput(st.name, (v) => (st.name = v), 'modelo')
    ),
    toggle('Encabezado y pie', prefs.header, (v) => ((prefs.header = v), savePrefs()), 'Nombre del archivo, proyecto y fecha'),
    h('p', { class: 'note' }, 'Se exporta la vista 3D desde el ángulo actual, con las clases visibles, el corte y las aristas, sobre fondo blanco.'),
    h('button', { class: 'btn primary block', id: 'btn-export', onclick: () => void exportIfc(st.name, st.fitAll) }, icon('pdf'), 'Exportar PDF')
  ]);
}

async function exportIfc(name: string, fitAll: boolean) {
  const view = view3d;
  if (!view) return;
  closeSheet();
  busy('Generando PDF…');
  await new Promise((r) => setTimeout(r, 40));
  try {
    const paper = PAPERS.find((p) => p.id === prefs.paper) || PAPERS[1];
    const fileOut = safeFile(name || baseName(fileName)) + '.pdf';
    const orientation = prefs.orientation === 'portrait' ? 'portrait' : 'landscape';
    const project = view.info?.project || '';
    const bytes = await exportIfcPdf(
      view,
      {
        paper,
        orientation,
        fitAll,
        dpi: prefs.dpi,
        marginMm: Math.max(prefs.margin, 5),
        header: prefs.header ? baseName(fileName) : '',
        footer: prefs.header ? [project, new Date().toLocaleDateString('es'), 'Visor CAD'].filter(Boolean).join('  ·  ') : '',
        title: baseName(fileOut)
      },
      (m) => busy(m)
    );
    busy('Guardando…');
    const saved = await host.savePdf(bytes, fileOut);
    busy(null);
    if (!saved.ok) throw new Error(saved.error || 'No se pudo guardar el PDF.');
    exportResultSheet(saved, fileOut, [`${paper.name} ${orientation === 'landscape' ? 'horizontal' : 'vertical'}`, fmtBytes(bytes.length), `${prefs.dpi} ppp`]);
  } catch (e) {
    busy(null);
    alertDialog('No se pudo exportar', errText(e));
  }
}

// ───────────── información ─────────────

function infoSheet() {
  const dl = h('dl', { class: 'kv' });
  const add = (k: string, v: string | number | null | undefined) => {
    if (v === null || v === undefined || v === '') return;
    dl.append(h('dt', null, k), h('dd', null, String(v)));
  };
  add('Archivo', fileName);
  add('Tamaño', fmtBytes(fileSize));
  const body: Node[] = [dl];
  if (mode === 'dwg' && drawing) {
    const d = drawing;
    add('Versión', d.version);
    add('Unidades', unitInfo().name);
    add('Entidades', d.entityCount.toLocaleString('es'));
    add('Capas', d.layers.length);
    add('Espacios', d.spaces.map((s) => s.name).join(', '));
    const sp = view2d?.space;
    if (sp?.bbox) add('Extensión', `${fmtNum(sp.bbox[2] - sp.bbox[0])} × ${fmtNum(sp.bbox[3] - sp.bbox[1])} ${unitInfo().abbr}`);
    for (const w of d.warnings) body.push(h('div', { class: 'warn' }, w));
  } else if (mode === 'ifc' && ifcResult) {
    const i = ifcResult.info;
    add('Esquema', i.schema);
    add('Proyecto', i.project);
    add('Elementos', i.elementCount.toLocaleString('es'));
    add('Triángulos', i.triangleCount.toLocaleString('es'));
    add('Dimensiones', `${fmtNum(i.bbox[3] - i.bbox[0], 2)} × ${fmtNum(i.bbox[5] - i.bbox[2], 2)} × ${fmtNum(i.bbox[4] - i.bbox[1], 2)} m`);
    if (i.storeys.length) add('Niveles', i.storeys.map((s) => `${s.name} (${fmtNum(s.elevation, 2)} m)`).join(', '));
  }
  body.push(h('p', { class: 'note' }, `Visor CAD ${host.appVersion()} · Software libre (GPL-3.0). Usa LibreDWG, web-ifc, three.js y jsPDF.`));
  openSheet('Información', body);
}

// ───────────── arranque ─────────────

function goBack(): boolean {
  if (!$('#busy').hidden) return true;
  if (isSheetOpen()) {
    closeSheet();
    return true;
  }
  if (view2d?.isMeasuring) {
    toggleMeasure();
    return true;
  }
  if (mode !== 'home') {
    closeDocument();
    showHome();
    return true;
  }
  return false;
}

function start() {
  initWidgets();
  $('#appbar-mark').innerHTML = LOGO;
  $('#btn-back').append(icon('back'));
  $('#btn-back').addEventListener('click', () => void goBack());
  $('#btn-info').append(icon('info'));
  $('#btn-info').addEventListener('click', infoSheet);

  // La fuente del dibujo debe estar lista antes del primer pintado
  void document.fonts
    ?.load(`100px ${FONT_FAMILY}`)
    .then(() => view2d?.invalidate())
    .catch(() => undefined);

  host.initHost({
    fileReady: (ref) => void openRef(ref),
    fileError: (m) => {
      busy(null);
      alertDialog('No se pudo abrir el archivo', m);
    },
    back: goBack,
    exportSavedAs: (loc) => {
      const el = document.getElementById('export-location');
      if (el) el.textContent = loc;
      toast('Copia guardada');
    }
  });

  // En navegador de escritorio también se puede arrastrar un archivo
  document.addEventListener('dragover', (ev) => ev.preventDefault());
  document.addEventListener('drop', (ev) => {
    ev.preventDefault();
    const f = ev.dataTransfer?.files?.[0];
    if (f) host.offerBrowserFile(f);
  });
  window.addEventListener('error', (ev) => console.error('Error no controlado:', ev.message));

  showHome();
  // Acceso para pruebas automatizadas y depuración desde la consola
  (window as unknown as Record<string, unknown>).__visor = {
    get view2d() {
      return view2d;
    },
    get view3d() {
      return view3d;
    },
    get drawing() {
      return drawing;
    }
  };
}

start();
