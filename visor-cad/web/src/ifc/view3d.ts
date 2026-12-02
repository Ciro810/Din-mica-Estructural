// Visor 3D de modelos IFC con three.js: órbita táctil, filtros por clase, corte
// horizontal, aristas, selección de elementos y captura de alta resolución para PDF.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { IfcGroup, IfcLoadResult, IfcModelInfo } from './model';
import { friendlyTypeName, prettyIfcName } from './model';

export type ViewName = 'iso' | 'top' | 'bottom' | 'front' | 'back' | 'left' | 'right';

export interface TypeEntry {
  type: number;
  typeName: string;
  label: string;
  count: number;
  visible: boolean;
}

interface GroupObjects {
  group: IfcGroup;
  mesh: THREE.Mesh;
  edges: THREE.LineSegments | null;
  box: THREE.Box3;
}

/** Tabla sRGB (8 bits) → lineal (8 bits) para los colores por vértice. */
const SRGB_TO_LINEAR = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    t[i] = Math.round((c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)) * 255);
  }
  return t;
})();

const HIDDEN_BY_DEFAULT = /^IFC(SPACE|OPENINGELEMENT|VIRTUALELEMENT)$/i;

export class View3D {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private persp: THREE.PerspectiveCamera;
  private ortho: THREE.OrthographicCamera;
  private camera: THREE.PerspectiveCamera | THREE.OrthographicCamera;
  private controls: OrbitControls;
  private headlight: THREE.DirectionalLight;
  private root = new THREE.Group();
  private objects: GroupObjects[] = [];
  private typeGroups = new Map<number, THREE.Group>();
  private typeList: TypeEntry[] = [];
  private highlight = new THREE.Group();
  private box = new THREE.Box3();
  private clip = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0);
  private sectionY: number | null = null;
  private edgesOn = true;
  private light = false;
  private raf = 0;
  private needs = false;
  private resizeObs: ResizeObserver;
  private disposed = false;
  private down: { x: number; y: number; t: number } | null = null;
  private selected: number | null = null;
  info: IfcModelInfo | null = null;

  onPick: ((expressID: number | null) => void) | null = null;
  onContextLost: (() => void) | null = null;

  constructor(private host: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.domElement.className = 'ifc-canvas';
    host.appendChild(this.renderer.domElement);
    this.renderer.domElement.addEventListener('webglcontextlost', (ev) => {
      ev.preventDefault();
      this.onContextLost?.();
    });

    this.persp = new THREE.PerspectiveCamera(45, 1, 0.05, 5000);
    this.ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, -5000, 5000);
    this.camera = this.persp;
    this.controls = this.makeControls(this.camera);

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x9aa3ad, 1.9));
    this.headlight = new THREE.DirectionalLight(0xffffff, 1.7);
    this.scene.add(this.headlight);
    this.scene.add(this.headlight.target);
    this.scene.add(this.root);
    this.scene.add(this.highlight);
    this.applyBackground();

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(host);
    this.resize();
    this.bindPick();
  }

  private makeControls(cam: THREE.Camera): OrbitControls {
    const c = new OrbitControls(cam, this.renderer.domElement);
    c.enableDamping = false;
    c.zoomToCursor = true;
    c.screenSpacePanning = true;
    c.rotateSpeed = 0.9;
    c.zoomSpeed = 1.1;
    c.addEventListener('change', () => this.requestRender());
    return c;
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.resizeObs.disconnect();
    this.controls.dispose();
    this.clearModel();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }

  private clearModel() {
    for (const o of this.objects) {
      o.mesh.geometry.dispose();
      (o.mesh.material as THREE.Material).dispose();
      if (o.edges) {
        o.edges.geometry.dispose();
        (o.edges.material as THREE.Material).dispose();
      }
    }
    this.objects = [];
    this.root.clear();
    this.typeGroups.clear();
    this.typeList = [];
    this.clearHighlight();
  }

  // ───────────── modelo ─────────────

  setModel(result: IfcLoadResult) {
    this.clearModel();
    this.info = result.info;
    const counts = new Map<number, TypeEntry>();
    for (const g of result.groups) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(g.positions, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(g.normals, 3, true));
      const col = g.colors;
      for (let i = 0; i < col.length; i += 4) {
        col[i] = SRGB_TO_LINEAR[col[i]];
        col[i + 1] = SRGB_TO_LINEAR[col[i + 1]];
        col[i + 2] = SRGB_TO_LINEAR[col[i + 2]];
      }
      geo.setAttribute('color', new THREE.BufferAttribute(col, 4, true));
      geo.setIndex(new THREE.BufferAttribute(g.indices, 1));
      geo.computeBoundingBox();
      geo.computeBoundingSphere();
      const mat = new THREE.MeshLambertMaterial({
        vertexColors: true,
        side: THREE.DoubleSide,
        transparent: g.transparent,
        depthWrite: !g.transparent,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.renderOrder = g.transparent ? 2 : 0;
      mesh.matrixAutoUpdate = false;

      let edges: THREE.LineSegments | null = null;
      if (g.edges.length) {
        const eg = new THREE.BufferGeometry();
        eg.setAttribute('position', new THREE.BufferAttribute(g.edges, 3));
        eg.boundingSphere = geo.boundingSphere!.clone();
        edges = new THREE.LineSegments(eg, new THREE.LineBasicMaterial({ color: 0x10151a, transparent: true, opacity: 0.55 }));
        edges.renderOrder = 1;
        edges.matrixAutoUpdate = false;
        edges.visible = this.edgesOn;
      }

      let tg = this.typeGroups.get(g.type);
      let entry = counts.get(g.type);
      if (!tg || !entry) {
        tg = new THREE.Group();
        entry = { type: g.type, typeName: g.typeName, label: friendlyTypeName(g.typeName), count: 0, visible: !HIDDEN_BY_DEFAULT.test(g.typeName) };
        tg.visible = entry.visible;
        this.typeGroups.set(g.type, tg);
        counts.set(g.type, entry);
        this.root.add(tg);
      }
      entry.count += g.elementCount;
      tg.add(mesh);
      if (edges) tg.add(edges);
      this.objects.push({ group: g, mesh, edges, box: geo.boundingBox!.clone() });
    }
    this.typeList = [...counts.values()].sort((a, b) => a.label.localeCompare(b.label, 'es'));
    // Clases distintas con el mismo nombre en español se distinguen por su nombre IFC
    const seen = new Map<string, number>();
    for (const t of this.typeList) seen.set(t.label, (seen.get(t.label) || 0) + 1);
    for (const t of this.typeList) if ((seen.get(t.label) || 0) > 1) t.label = `${t.label} (${prettyIfcName(t.typeName)})`;
    this.updateBox();
    this.setView('iso');
  }

  get types(): TypeEntry[] {
    return this.typeList;
  }

  setTypeVisible(type: number, visible: boolean) {
    const tg = this.typeGroups.get(type);
    const entry = this.typeList.find((t) => t.type === type);
    if (!tg || !entry) return;
    tg.visible = visible;
    entry.visible = visible;
    if (!visible && this.selected !== null) this.select(null);
    this.requestRender();
  }

  setAllTypes(visible: boolean) {
    for (const t of this.typeList) {
      t.visible = visible;
      const tg = this.typeGroups.get(t.type);
      if (tg) tg.visible = visible;
    }
    this.requestRender();
  }

  private updateBox() {
    this.box.makeEmpty();
    for (const o of this.objects) this.box.union(o.box);
    if (this.box.isEmpty()) this.box.set(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
  }

  /** Caja de lo que está visible (para encuadrar). */
  private visibleBox(): THREE.Box3 {
    const b = new THREE.Box3();
    for (const o of this.objects) if (o.mesh.parent?.visible) b.union(o.box);
    if (b.isEmpty()) b.copy(this.box);
    if (this.sectionY !== null && b.max.y > this.sectionY && this.sectionY > b.min.y) b.max.y = this.sectionY;
    return b;
  }

  // ───────────── cámara ─────────────

  get heightRange(): [number, number] {
    return [this.box.min.y, this.box.max.y];
  }
  get isOrtho() {
    return this.camera === this.ortho;
  }
  get edgesVisible() {
    return this.edgesOn;
  }
  get isLight() {
    return this.light;
  }
  get section(): number | null {
    return this.sectionY;
  }

  setView(name: ViewName) {
    const dirs: Record<ViewName, [number, number, number]> = {
      iso: [1, 0.75, 1],
      top: [0, 1, 0.0001],
      bottom: [0, -1, 0.0001],
      front: [0, 0, 1],
      back: [0, 0, -1],
      left: [-1, 0, 0],
      right: [1, 0, 0]
    };
    const d = new THREE.Vector3(...dirs[name]).normalize();
    this.frame(d);
  }

  fit() {
    const d = new THREE.Vector3().subVectors(this.camera.position, this.controls.target);
    if (d.lengthSq() < 1e-12) d.set(1, 0.75, 1);
    this.frame(d.normalize());
  }

  /** Coloca la cámara mirando al centro de lo visible desde la dirección dada, ajustando a su caja. */
  private frame(dir: THREE.Vector3, aspect = this.aspect()) {
    const b = this.visibleBox();
    const center = b.getCenter(new THREE.Vector3());
    const radius = Math.max(b.getSize(new THREE.Vector3()).length() / 2, 0.01);
    // Ejes de cámara para esa dirección (la cámara mira hacia -dir)
    const zc = dir.clone().normalize();
    const xc = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), zc);
    if (xc.lengthSq() < 1e-10) xc.set(1, 0, 0);
    xc.normalize();
    const yc = new THREE.Vector3().crossVectors(zc, xc);
    const tv = Math.tan((this.persp.fov * Math.PI) / 360);
    const th = tv * aspect;
    let dist = 0;
    let hx = 0;
    let hy = 0;
    const c = new THREE.Vector3();
    for (let i = 0; i < 8; i++) {
      c.set(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z).sub(center);
      const x = Math.abs(c.dot(xc));
      const y = Math.abs(c.dot(yc));
      const z = c.dot(zc);
      dist = Math.max(dist, z + y / tv, z + x / th);
      hx = Math.max(hx, x);
      hy = Math.max(hy, y);
    }
    dist = Math.max(dist * 1.06, 0.05);
    this.controls.target.copy(center);
    this.persp.position.copy(center).addScaledVector(zc, dist);
    this.persp.near = Math.min(Math.max(radius / 2000, 0.02), 5);
    this.persp.far = Math.max(dist + radius * 20, 2000);
    this.persp.updateProjectionMatrix();
    this.ortho.position.copy(center).addScaledVector(zc, Math.max(radius * 4, 10));
    // Media altura/anchura ortogonal que contiene la caja con la proporción dada
    const half = Math.max(aspect >= 1 ? Math.max(hy, hx / aspect) : Math.max(hx, hy * aspect), 0.01) * 1.06;
    this.setOrthoFrustum(half, aspect);
    this.ortho.zoom = 1;
    this.ortho.updateProjectionMatrix();
    this.controls.update();
    this.requestRender();
  }

  private aspect(): number {
    const el = this.renderer.domElement;
    return el.clientWidth > 0 && el.clientHeight > 0 ? el.clientWidth / el.clientHeight : 1;
  }

  private orthoHalf = 10;
  private setOrthoFrustum(half: number, aspect = this.aspect()) {
    this.orthoHalf = half;
    const hx = aspect >= 1 ? half * aspect : half;
    const hy = aspect >= 1 ? half : half / aspect;
    this.ortho.left = -hx;
    this.ortho.right = hx;
    this.ortho.top = hy;
    this.ortho.bottom = -hy;
    const r = this.box.getSize(new THREE.Vector3()).length();
    this.ortho.near = -r * 10 - 100;
    this.ortho.far = r * 10 + 100;
  }

  setOrtho(on: boolean) {
    if (on === this.isOrtho) return;
    const target = this.controls.target.clone();
    const from = this.camera;
    const offset = new THREE.Vector3().subVectors(from.position, target);
    const dist = offset.length() || 1;
    if (on) {
      // Se conserva el tamaño aparente a la distancia del objetivo
      const half = dist * Math.tan((this.persp.fov * Math.PI) / 360);
      const aspect = this.aspect();
      this.setOrthoFrustum(aspect >= 1 ? half : half * aspect);
      this.ortho.zoom = 1;
      this.ortho.position.copy(from.position);
      this.ortho.quaternion.copy(from.quaternion);
      this.ortho.updateProjectionMatrix();
      this.camera = this.ortho;
    } else {
      const aspect = this.aspect();
      const half = (aspect >= 1 ? this.orthoHalf : this.orthoHalf / aspect) / this.ortho.zoom;
      const d = half / Math.tan((this.persp.fov * Math.PI) / 360);
      this.persp.position.copy(target).addScaledVector(offset.normalize(), d);
      this.persp.quaternion.copy(from.quaternion);
      this.persp.updateProjectionMatrix();
      this.camera = this.persp;
    }
    this.controls.dispose();
    this.controls = this.makeControls(this.camera);
    this.controls.target.copy(target);
    this.controls.update();
    this.requestRender();
  }

  // ───────────── apariencia ─────────────

  setEdges(on: boolean) {
    this.edgesOn = on;
    for (const o of this.objects) if (o.edges) o.edges.visible = on;
    this.requestRender();
  }

  setLight(light: boolean) {
    this.light = light;
    this.applyBackground();
    this.requestRender();
  }

  private applyBackground() {
    this.scene.background = new THREE.Color(this.light ? 0xf3f5f7 : 0x171c22);
  }

  /** Corte horizontal: oculta todo lo que queda por encima de la cota `y` (null lo desactiva). */
  setSection(y: number | null) {
    this.sectionY = y;
    if (y === null) this.renderer.clippingPlanes = [];
    else {
      this.clip.constant = y;
      this.renderer.clippingPlanes = [this.clip];
    }
    this.requestRender();
  }

  // ───────────── selección ─────────────

  private bindPick() {
    const el = this.renderer.domElement;
    el.addEventListener('pointerdown', (ev) => {
      this.down = ev.isPrimary ? { x: ev.clientX, y: ev.clientY, t: performance.now() } : null;
    });
    el.addEventListener('pointerup', (ev) => {
      const d = this.down;
      this.down = null;
      if (!d || !ev.isPrimary) return;
      if (Math.hypot(ev.clientX - d.x, ev.clientY - d.y) > 8 || performance.now() - d.t > 400) return;
      const r = el.getBoundingClientRect();
      this.pick(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    });
  }

  private pick(nx: number, ny: number) {
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(nx, ny), this.camera);
    const meshes = this.objects.filter((o) => o.mesh.parent?.visible).map((o) => o.mesh);
    const hits = ray.intersectObjects(meshes, false);
    let id: number | null = null;
    for (const h of hits) {
      if (this.sectionY !== null && h.point.y > this.sectionY + 1e-6) continue;
      const obj = this.objects.find((o) => o.mesh === h.object);
      if (!obj || h.faceIndex == null) continue;
      id = rangeLookup(obj.group.ranges, h.faceIndex * 3);
      if (id !== null) break;
    }
    this.select(id);
    this.onPick?.(id);
  }

  private clearHighlight() {
    for (const c of [...this.highlight.children]) {
      const m = c as THREE.Mesh;
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    this.highlight.clear();
  }

  select(expressID: number | null) {
    this.selected = expressID;
    this.clearHighlight();
    if (expressID !== null) {
      for (const o of this.objects) {
        const r = o.group.ranges;
        let n = 0;
        for (let i = 0; i < r.length; i += 3) if (r[i + 2] === expressID) n += r[i + 1];
        if (n === 0) continue;
        const idx = new Uint32Array(n);
        let k = 0;
        const src = o.group.indices;
        for (let i = 0; i < r.length; i += 3) {
          if (r[i + 2] !== expressID) continue;
          idx.set(src.subarray(r[i], r[i] + r[i + 1]), k);
          k += r[i + 1];
        }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', o.mesh.geometry.getAttribute('position'));
        geo.setAttribute('normal', o.mesh.geometry.getAttribute('normal'));
        geo.setIndex(new THREE.BufferAttribute(idx, 1));
        geo.boundingSphere = o.mesh.geometry.boundingSphere!.clone();
        const mat = new THREE.MeshLambertMaterial({ color: 0xff9a1f, emissive: 0x7a3d00, side: THREE.DoubleSide, transparent: true, opacity: 0.92, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
        const mesh = new THREE.Mesh(geo, mat);
        mesh.renderOrder = 3;
        this.highlight.add(mesh);
      }
    }
    this.requestRender();
  }

  // ───────────── render ─────────────

  private resize() {
    if (this.disposed) return;
    const r = this.host.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width));
    const h = Math.max(1, Math.round(r.height));
    this.renderer.setSize(w, h, true);
    this.persp.aspect = w / h;
    this.persp.updateProjectionMatrix();
    this.setOrthoFrustum(this.orthoHalf);
    this.ortho.updateProjectionMatrix();
    this.requestRender();
  }

  requestRender() {
    if (this.disposed) return;
    this.needs = true;
    if (!this.raf) this.raf = requestAnimationFrame(() => this.render());
  }

  private render() {
    this.raf = 0;
    if (this.disposed || !this.needs) return;
    this.needs = false;
    this.draw();
  }

  private draw() {
    // La luz direccional acompaña a la cámara, ligeramente desplazada
    const cam = this.camera;
    const off = new THREE.Vector3(0.35, 0.6, 1).applyQuaternion(cam.quaternion);
    this.headlight.position.copy(this.controls.target).addScaledVector(off, 100);
    this.headlight.target.position.copy(this.controls.target);
    this.headlight.target.updateMatrixWorld();
    this.renderer.render(this.scene, cam);
  }

  /**
   * Captura la vista actual con fondo blanco al tamaño pedido (en píxeles).
   * Devuelve un JPEG en data URL y el tamaño realmente usado.
   */
  snapshot(width: number, height: number, fitAll = false): { dataUrl: string; width: number; height: number } {
    const gl = this.renderer.getContext();
    const maxSide = Math.min(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) || 4096, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096, 6000);
    let k = Math.min(1, maxSide / Math.max(width, height));
    k = Math.min(k, Math.sqrt(16e6 / (width * height)));
    const w = Math.max(16, Math.round(width * k));
    const h = Math.max(16, Math.round(height * k));

    const prevSize = this.renderer.getSize(new THREE.Vector2());
    const prevRatio = this.renderer.getPixelRatio();
    const prevBg = this.scene.background;
    const prevFov = this.persp.fov;
    const prevAspect = this.persp.aspect;
    const o = this.ortho;
    const prevOrtho = [o.left, o.right, o.top, o.bottom];
    const prevHalf = this.orthoHalf;
    const prevState = { pp: this.persp.position.clone(), op: o.position.clone(), zoom: o.zoom, target: this.controls.target.clone(), near: this.persp.near, far: this.persp.far };
    const screenAspect = prevAspect;
    const pageAspect = w / h;

    this.scene.background = new THREE.Color(0xffffff);
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(w, h, false);
    this.persp.aspect = pageAspect;
    if (fitAll) {
      // Reencuadra todo lo visible para la proporción de la hoja, desde el mismo ángulo
      const dir = new THREE.Vector3().subVectors(this.camera.position, this.controls.target);
      if (dir.lengthSq() < 1e-12) dir.set(1, 0.75, 1);
      this.frame(dir.normalize(), pageAspect);
    } else {
      // Todo lo que se ve en pantalla debe caber en la hoja aunque cambie la proporción
      if (pageAspect < screenAspect) {
        const vf = (prevFov * Math.PI) / 180;
        const hf = 2 * Math.atan(Math.tan(vf / 2) * screenAspect);
        this.persp.fov = (2 * Math.atan(Math.tan(hf / 2) / pageAspect) * 180) / Math.PI;
      }
      this.persp.updateProjectionMatrix();
      const hx = Math.max(o.right, o.top * pageAspect);
      o.left = -hx;
      o.right = hx;
      o.top = hx / pageAspect;
      o.bottom = -hx / pageAspect;
      o.updateProjectionMatrix();
    }

    let dataUrl = '';
    try {
      this.draw();
      dataUrl = this.renderer.domElement.toDataURL('image/jpeg', 0.93);
    } finally {
      this.scene.background = prevBg;
      this.persp.fov = prevFov;
      this.persp.aspect = prevAspect;
      this.persp.updateProjectionMatrix();
      this.persp.position.copy(prevState.pp);
      this.persp.near = prevState.near;
      this.persp.far = prevState.far;
      this.persp.updateProjectionMatrix();
      o.position.copy(prevState.op);
      o.zoom = prevState.zoom;
      this.orthoHalf = prevHalf;
      [o.left, o.right, o.top, o.bottom] = prevOrtho;
      o.updateProjectionMatrix();
      this.controls.target.copy(prevState.target);
      this.controls.update();
      this.renderer.setPixelRatio(prevRatio);
      this.renderer.setSize(prevSize.x, prevSize.y, true);
      this.draw();
    }
    return { dataUrl, width: w, height: h };
  }
}

/** Busca en las ternas [inicio, cantidad, id] el elemento que contiene el índice dado. */
function rangeLookup(ranges: Uint32Array, index: number): number | null {
  let lo = 0;
  let hi = ranges.length / 3 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = ranges[mid * 3];
    if (index < start) hi = mid - 1;
    else if (index >= start + ranges[mid * 3 + 1]) lo = mid + 1;
    else return ranges[mid * 3 + 2];
  }
  return null;
}
