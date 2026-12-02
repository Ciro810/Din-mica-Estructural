// Tipos compartidos entre el worker IFC y el visor 3D.

/** Geometría fusionada de todos los elementos de una clase IFC (opacos o translúcidos). */
export interface IfcGroup {
  /** Código de tipo IFC (web-ifc) y su nombre, p. ej. "IFCWALL". */
  type: number;
  typeName: string;
  transparent: boolean;
  positions: Float32Array;
  /** Normales cuantizadas a 8 bits con signo. */
  normals: Int8Array;
  /** Color RGBA por vértice. */
  colors: Uint8Array;
  indices: Uint32Array;
  /** Ternas [inicioÍndice, nºÍndices, expressID] por elemento, en orden creciente. */
  ranges: Uint32Array;
  /** Aristas vivas como segmentos [x,y,z, x,y,z]. */
  edges: Float32Array;
  elementCount: number;
}

export interface IfcStorey {
  name: string;
  /** Cota en el sistema de la escena (metros, eje Y hacia arriba). */
  y: number;
  /** Cota tal como figura en el archivo, ya en metros. */
  elevation: number;
}

export interface IfcModelInfo {
  schema: string;
  project: string;
  storeys: IfcStorey[];
  elementCount: number;
  triangleCount: number;
  /** [minx, miny, minz, maxx, maxy, maxz] de la escena. */
  bbox: [number, number, number, number, number, number];
}

export interface IfcLoadResult {
  groups: IfcGroup[];
  info: IfcModelInfo;
}

export interface IfcPropertyGroup {
  name: string;
  props: { name: string; value: string }[];
}

export interface IfcElementProps {
  expressID: number;
  type: string;
  name: string;
  groups: IfcPropertyGroup[];
}

/** Nombres en español de las clases IFC más habituales. */
const TYPE_NAMES: Record<string, string> = {
  IFCWALL: 'Muros',
  IFCWALLSTANDARDCASE: 'Muros',
  IFCCURTAINWALL: 'Muros cortina',
  IFCSLAB: 'Losas',
  IFCROOF: 'Cubiertas',
  IFCBEAM: 'Vigas',
  IFCCOLUMN: 'Columnas',
  IFCFOOTING: 'Zapatas',
  IFCPILE: 'Pilotes',
  IFCMEMBER: 'Elementos lineales',
  IFCPLATE: 'Placas',
  IFCREINFORCINGBAR: 'Barras de refuerzo',
  IFCREINFORCINGMESH: 'Mallas de refuerzo',
  IFCTENDON: 'Tendones',
  IFCDOOR: 'Puertas',
  IFCWINDOW: 'Ventanas',
  IFCSTAIR: 'Escaleras',
  IFCSTAIRFLIGHT: 'Tramos de escalera',
  IFCRAMP: 'Rampas',
  IFCRAMPFLIGHT: 'Tramos de rampa',
  IFCRAILING: 'Barandas',
  IFCCOVERING: 'Revestimientos',
  IFCFURNISHINGELEMENT: 'Mobiliario',
  IFCFURNITURE: 'Mobiliario',
  IFCSPACE: 'Espacios',
  IFCSITE: 'Terreno',
  IFCBUILDINGELEMENTPROXY: 'Elementos genéricos',
  IFCBUILDINGELEMENTPART: 'Partes de elemento',
  IFCELEMENTASSEMBLY: 'Ensamblajes',
  IFCMECHANICALFASTENER: 'Fijaciones mecánicas',
  IFCFASTENER: 'Fijaciones',
  IFCDISCRETEACCESSORY: 'Accesorios',
  IFCFLOWSEGMENT: 'Tuberías y conductos',
  IFCFLOWFITTING: 'Accesorios de tubería',
  IFCFLOWTERMINAL: 'Terminales',
  IFCPIPESEGMENT: 'Tuberías',
  IFCPIPEFITTING: 'Accesorios de tubería',
  IFCDUCTSEGMENT: 'Conductos',
  IFCDUCTFITTING: 'Accesorios de conducto',
  IFCOPENINGELEMENT: 'Huecos',
  IFCGEOGRAPHICELEMENT: 'Elementos geográficos',
  IFCCHIMNEY: 'Chimeneas',
  IFCSHADINGDEVICE: 'Protecciones solares',
  IFCTRANSPORTELEMENT: 'Transporte'
};

/** Nombre en español de la clase si se conoce; si no, el nombre IFC con formato ("IfcWall"). */
export function friendlyTypeName(typeName: string): string {
  const es = TYPE_NAMES[typeName.toUpperCase()];
  return es || prettyIfcName(typeName);
}

export function prettyIfcName(typeName: string): string {
  const t = typeName.toUpperCase();
  if (!t.startsWith('IFC')) return typeName;
  return 'Ifc' + t.charAt(3) + t.slice(4).toLowerCase();
}
