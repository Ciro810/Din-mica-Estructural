// Empaqueta la capa web (app + workers) y copia los recursos estáticos a dist/.
//   node build.mjs            compilación de producción
//   node build.mjs --serve    compila sin minificar y sirve dist/ en http://localhost:5173
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, readFileSync, statSync, existsSync, createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, 'dist');
const serve = process.argv.includes('--serve');
const dev = serve || process.argv.includes('--dev');

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, 'fonts'), { recursive: true });

const common = {
  bundle: true,
  format: 'iife',
  target: ['chrome80', 'es2020'],
  minify: !dev,
  sourcemap: dev ? 'inline' : false,
  legalComments: 'none',
  logLevel: 'info',
  // Los workers y la app se sirven como scripts clásicos: la URL propia sale de location
  define: { 'import.meta.url': 'self.location.href' },
  // Dependencias opcionales de jsPDF que esta app no usa (HTML → PDF, SVG)
  external: ['html2canvas', 'dompurify', 'canvg'],
  plugins: [
    {
      // Módulos de Node referenciados por el código de carga de los WASM; nunca se ejecutan en el navegador
      name: 'sin-modulos-de-node',
      setup(b) {
        b.onResolve({ filter: /^(node:.*|fs|path|crypto|module|worker_threads|perf_hooks|os|url|ws)$/ }, () => ({ path: join(root, 'src/empty.ts') }));
      }
    }
  ]
};

await build({ ...common, entryPoints: { app: 'src/main.ts' }, outdir: dist, absWorkingDir: root });
await build({ ...common, entryPoints: { 'dwg-worker': 'src/dwg/worker.ts', 'ifc-worker': 'src/ifc/worker.ts' }, outdir: dist, absWorkingDir: root });
await build({ entryPoints: { app: 'src/styles.css' }, outdir: dist, absWorkingDir: root, bundle: true, minify: !dev, external: ['fonts/*'], logLevel: 'info' });

cpSync(join(root, 'index.html'), join(dist, 'index.html'));
cpSync(join(root, 'assets/fonts'), join(dist, 'fonts'), { recursive: true });
cpSync(join(root, 'node_modules/web-ifc/web-ifc.wasm'), join(dist, 'web-ifc.wasm'));
cpSync(join(root, 'node_modules/@mlightcad/libredwg-web/wasm/libredwg-web.wasm'), join(dist, 'libredwg-web.wasm'));

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
console.log(`\nvisor-cad-web ${pkg.version} → dist/`);

if (serve) {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm', '.ttf': 'font/ttf', '.json': 'application/json' };
  const port = Number(process.env.PORT) || 5173;
  createServer((req, res) => {
    const url = decodeURIComponent((req.url || '/').split('?')[0]);
    let file = normalize(join(dist, url === '/' ? 'index.html' : url));
    if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) {
      res.writeHead(404).end('No encontrado');
      return;
    }
    res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    createReadStream(file).pipe(res);
  }).listen(port, () => console.log(`Sirviendo en http://localhost:${port}`));
}
