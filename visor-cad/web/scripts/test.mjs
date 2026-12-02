// Pruebas de los lectores sin navegador.
//   node scripts/test.mjs                 comprueba los archivos de test/fixtures
//   node scripts/test.mjs plano.dwg ...   imprime un resumen de los archivos indicados
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { IfcAPI } from 'web-ifc';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cache = join(root, 'node_modules/.cache/visor');
await build({
  entryPoints: { parse: join(root, 'src/dwg/parse.ts'), ifc: join(root, 'src/ifc/loader.ts') },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outdir: cache,
  outExtension: { '.js': '.mjs' },
  external: ['@mlightcad/libredwg-web', 'web-ifc'],
  logLevel: 'warning'
});
const { parseDrawing } = await import(pathToFileURL(join(cache, 'parse.mjs')).href);
const { loadIfc, elementProps } = await import(pathToFileURL(join(cache, 'ifc.mjs')).href);
console.warn = () => {}; // avisos de decodificación de libredwg

const read = (file) => {
  const b = readFileSync(file);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
};

async function openDrawing(file) {
  const t0 = performance.now();
  const d = await parseDrawing(read(file), file);
  return { d, ms: Math.round(performance.now() - t0) };
}

async function openIfc(file) {
  const api = new IfcAPI();
  await api.Init();
  api.SetLogLevel(4);
  const t0 = performance.now();
  const { modelID, result } = loadIfc(api, new Uint8Array(read(file)));
  return { api, modelID, result, ms: Math.round(performance.now() - t0) };
}

function describeDrawing(file, d, ms) {
  console.log(`\n${file}  ${ms} ms · ${d.layers.length} capas · ${d.entityCount} entidades · unidades ${d.units}`);
  for (const s of d.spaces) {
    const verts = s.strokes.reduce((n, b) => n + b.coords.length / 2, 0);
    const paths = s.strokes.reduce((n, b) => n + b.starts.length - 1, 0);
    const fills = s.fills.reduce((n, f) => n + f.polys.length - 1, 0);
    console.log(`  · ${s.name}: ${paths} trazados (${verts} vértices), ${fills} rellenos, ${s.texts.length} textos, ${s.viewports.length} ventanas`);
  }
  for (const w of d.warnings) console.log('  ! ' + w);
}

function describeIfc(file, r, ms) {
  const i = r.info;
  console.log(`\n${file}  ${ms} ms · ${i.schema} · "${i.project}" · ${i.elementCount} elementos · ${i.triangleCount} triángulos`);
  console.log('  niveles: ' + (i.storeys.map((s) => `${s.name} (${s.elevation.toFixed(2)} m)`).join(', ') || '—'));
  for (const g of r.groups) console.log(`  · ${g.typeName}${g.transparent ? ' (translúcido)' : ''}: ${g.elementCount} elementos, ${g.indices.length / 3} triángulos, ${g.edges.length / 6} aristas`);
}

const args = process.argv.slice(2);
if (args.length) {
  // Modo inspección
  for (const file of args) {
    try {
      if (/\.ifc$/i.test(file)) {
        const { result, ms } = await openIfc(file);
        describeIfc(file, result, ms);
      } else {
        const { d, ms } = await openDrawing(file);
        describeDrawing(file, d, ms);
      }
    } catch (err) {
      console.log(`\n${file}  ERROR: ${err.message}`);
      process.exitCode = 1;
    }
  }
} else {
  const fx = (n) => join(root, 'test/fixtures', n);
  let passed = 0;
  const test = async (name, fn) => {
    try {
      await fn();
      passed++;
      console.log('  ✓ ' + name);
    } catch (err) {
      process.exitCode = 1;
      console.log('  ✗ ' + name + '\n    ' + String(err.message).split('\n').join('\n    '));
    }
  };

  console.log('DXF (planta.dxf)');
  const { d: dxf } = await openDrawing(fx('planta.dxf'));
  const model = dxf.spaces[0];
  await test('lee modelo y presentación', () => {
    assert.equal(dxf.spaces.length, 2);
    assert.equal(model.isModel, true);
    assert.equal(dxf.spaces[1].name, 'Layout1');
  });
  await test('unidades en metros y extensión coherente', () => {
    assert.equal(dxf.units, 6);
    const [x0, y0, x1, y1] = model.bbox;
    assert.ok(x0 > -1 && x1 < 13 && y0 > -5 && y1 < 10.5, `bbox ${model.bbox}`);
  });
  await test('texto con símbolos (UTF-8 reparado)', () => {
    const texts = model.texts.map((t) => t.text);
    assert.ok(texts.includes('PLANTA ESTRUCTURAL'), texts.join(' | '));
    assert.ok(texts.some((t) => t.includes('Ø12 c/15 ± 2°')), texts.join(' | '));
  });
  await test('texto centrado sobre su punto de alineación', () => {
    const a = model.texts.find((t) => t.text === 'A');
    // "A" está centrada en (0, -2.6) con altura 0.6
    assert.ok(Math.abs(a.x + (a.a * a.w) / 2) < 0.02, `x=${a.x}`);
    assert.ok(Math.abs(a.y + 0.3 + 2.6) < 0.02, `y=${a.y}`);
  });
  await test('polilínea cerrada con ancho y tipo de línea a trazos', () => {
    const wide = model.strokes.find((b) => b.ww > 0);
    assert.ok(wide, 'falta la polilínea con ancho');
    assert.ok(Math.abs(wide.ww - 0.2) < 1e-9);
    // cerrada: 4 vértices + repetición del primero
    assert.equal(wide.starts[1] - wide.starts[0], 5);
    assert.ok(model.strokes.some((b) => b.dash && b.dash.length >= 2), 'falta el tipo de línea CENTER');
  });
  await test('sombreados: relleno sólido y patrón de líneas', () => {
    assert.ok(model.fills.length >= 1);
    const hatchLayerSegments = model.strokes.reduce((n, b) => n + b.starts.length - 1, 0);
    assert.ok(hatchLayerSegments > 40, `sólo ${hatchLayerSegments} trazados`);
  });
  await test('ventana gráfica a escala 1:100 (mm de papel por m de modelo)', () => {
    const vp = dxf.spaces[1].viewports[0];
    assert.ok(vp, 'falta la ventana');
    assert.ok(Math.abs(vp.m[0] - 10) < 1e-6, `escala ${vp.m[0]}`);
    assert.ok(Math.abs(vp.x1 - vp.x0 - 360) < 1e-6);
  });

  console.log('DWG (example_2018.dwg)');
  const { d: dwg } = await openDrawing(fx('example_2018.dwg'));
  await test('lee entidades, bloques y cotas', () => {
    assert.equal(dwg.layers.length, 5);
    const m = dwg.spaces[0];
    assert.ok(m.count > 500, `primitivas: ${m.count}`);
    const texts = m.texts.map((t) => t.text);
    assert.ok(texts.includes('teksto simpla'));
    assert.ok(texts.includes('Alia linio.'), 'MTEXT de varias líneas');
    assert.ok(texts.some((t) => /^\d+[.,]\d+$/.test(t)), 'texto de cota');
  });
  await test('informa de lo que no puede representar', () => {
    assert.ok(dwg.skipped['3DSOLID'] >= 1);
    assert.ok(dwg.warnings.length >= 1);
  });

  console.log('IFC (columna.ifc)');
  const { api, modelID, result: ifc } = await openIfc(fx('columna.ifc'));
  await test('geometría en metros con el eje Z del IFC hacia arriba', () => {
    assert.equal(ifc.info.elementCount, 1);
    assert.equal(ifc.info.triangleCount, 12);
    const [x0, y0, z0, x1, y1, z1] = ifc.info.bbox;
    assert.ok(Math.abs(x1 - x0 - 0.4) < 1e-3 && Math.abs(z1 - z0 - 0.4) < 1e-3, `planta ${x1 - x0} × ${z1 - z0}`);
    assert.ok(Math.abs(y1 - y0 - 3.2) < 1e-3, `altura ${y1 - y0}`);
  });
  await test('clase, aristas y niveles', () => {
    assert.equal(ifc.groups.length, 1);
    assert.match(ifc.groups[0].typeName, /^ifccolumn$/i);
    assert.equal(ifc.groups[0].edges.length / 6, 12);
    assert.deepEqual(ifc.info.storeys.map((s) => [s.name, +s.elevation.toFixed(3)]), [['Planta baja', 0], ['Planta alta', 3.2]]);
    assert.equal(ifc.info.project, 'Edificio de prueba');
  });
  await test('propiedades del elemento', async () => {
    const p = await elementProps(api, modelID, ifc.groups[0].ranges[2]);
    assert.equal(p.name, 'C-1');
    const flat = Object.fromEntries(p.groups.flatMap((g) => g.props.map((x) => [x.name, x.value])));
    assert.equal(flat['Descripción'], 'Columna de hormigón');
    assert.equal(flat['LoadBearing'], 'Sí');
    assert.equal(flat['Reference'], 'C 40x40');
  });

  console.log(process.exitCode ? '\nHay pruebas fallidas.' : `\n${passed} pruebas correctas.`);
}
process.exit(process.exitCode || 0);
