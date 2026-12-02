# Visor CAD — IFC, DWG y DXF en Android, con exportación a PDF

Aplicación Android para abrir planos **DWG/DXF** y modelos **IFC** en el teléfono,
revisarlos y exportarlos a **PDF** directamente, sin conexión y sin enviar los archivos
a ningún servidor (la app ni siquiera pide permiso de Internet).

## Qué hace

**Planos DWG y DXF (2D)**

- Lee DWG de AutoCAD R13 a 2018 y DXF (texto o binario).
- Desplazamiento y zoom con los dedos; doble toque para acercar.
- Espacio modelo y presentaciones (layouts) con sus ventanas gráficas.
- Capas: mostrar u ocultar, con su color y número de objetos.
- Medición de distancias, longitudes acumuladas y áreas, con ajuste a vértices.
- Fondo oscuro o claro y visualización opcional de grosores de línea.
- **PDF vectorial**: papel A4–A0, Carta, Oficio o Tabloide; orientación; ajuste a la hoja
  o escala exacta (1:1 … 1:5000); todo el dibujo o sólo lo que se ve; negro, color o
  grises; grosores de línea; margen y pie opcional. El texto del PDF se puede buscar y
  el dibujo se amplía sin perder nitidez.

**Modelos IFC (3D)**

- IFC 2x3 e IFC 4 (formato STEP `.ifc`).
- Órbita, desplazamiento y zoom táctiles; vistas isométrica, planta, frente, etc.;
  proyección en perspectiva u ortogonal.
- Filtro por clase (muros, losas, vigas, columnas…), aristas y fondo claro u oscuro.
- Corte horizontal a cualquier altura o sobre un nivel del edificio.
- Toca un elemento para ver sus propiedades, conjuntos de propiedades y materiales.
- **PDF** de la vista (150–300 ppp) con encabezado y pie.

**Archivos**

- Se abren desde la propia app o con «Abrir con» desde el gestor de archivos, el
  correo, WhatsApp, Drive, etc. La app recuerda los últimos archivos abiertos.
- Los PDF se guardan en `Descargas/VisorCAD` y se pueden abrir, compartir o copiar a
  otra carpeta desde la misma pantalla.

## Instalar

1. Descarga `VisorCAD.apk` en el teléfono (desde la pestaña *Actions* de GitHub →
   última ejecución de «Visor CAD (APK)» → artefacto `VisorCAD-apk`, o el que te hayan
   enviado).
2. Ábrelo y acepta «Instalar aplicaciones desconocidas» para la app desde la que lo
   abres. Requiere Android 8.0 o posterior.

## Compilar

Requisitos: Node.js 20+, JDK 17+ y el SDK de Android (plataforma 35) con
`ANDROID_HOME` definido o `android/local.properties` apuntando a él.

```bash
cd visor-cad/android
./gradlew assembleRelease
# → app/build/outputs/apk/release/app-release.apk
```

Gradle instala las dependencias de `web/`, empaqueta la capa web y la incluye en el APK.
Cada *push* que toque `visor-cad/` compila además el APK en GitHub Actions.

Para trabajar sólo en la interfaz, sin teléfono:

```bash
cd visor-cad/web
npm ci
npm run dev        # http://localhost:5173 (en el navegador se usa un selector de archivos normal)
npm test           # pruebas de los lectores DWG/DXF/IFC
npm run typecheck
node scripts/test.mjs plano.dwg modelo.ifc   # resumen de cualquier archivo
```

## Cómo está hecho

```
visor-cad/
├─ android/   Contenedor nativo (Kotlin): WebView, apertura de archivos, recientes,
│             guardado en Descargas y compartir. Sin permisos.
└─ web/       Interfaz y motores (TypeScript):
   ├─ src/dwg/   lectura con LibreDWG (WebAssembly) → escena 2D → canvas
   ├─ src/ifc/   lectura con web-ifc (WebAssembly) → three.js
   ├─ src/pdf/   PDF vectorial (planos) y de imagen (3D) con jsPDF
   └─ src/ui/    componentes de interfaz
```

El dibujo se convierte una sola vez en una escena 2D (trazos, rellenos y textos por
capa, con los arcos como curvas exactas). Esa misma escena se pinta en pantalla y en
el PDF, por eso lo exportado coincide con lo que se ve. La lectura de archivos corre
en *Web Workers* para no bloquear la interfaz.

## Limitaciones conocidas

- Los textos se dibujan con una fuente sans genérica (Liberation Sans), no con las
  fuentes SHX/TrueType del dibujo: el ancho de los rótulos puede variar ligeramente.
- No se representan sólidos 3D ACIS, imágenes ráster incrustadas, objetos OLE,
  *wipeouts* ni tolerancias geométricas; la app avisa de lo que omite (botón ⓘ).
- Sin tablas de estilos de trazado (CTB/STB): el PDF usa los grosores guardados en el
  dibujo. Las ventanas de presentación con vista 3D o recorte no rectangular no se muestran.
- Referencias externas (XREF) no se cargan.
- IFC: no se admiten IFCZIP ni IFCXML. El PDF de un modelo es una imagen, no vectores.
- Archivos muy grandes dependen de la memoria del teléfono; si el visor se queda sin
  memoria se reinicia y lo indica.

## Licencia

GPL-3.0-or-later (ver `LICENSE`), porque la lectura de DWG usa
[LibreDWG](https://www.gnu.org/software/libredwg/) (GPL-3) a través de
[`@mlightcad/libredwg-web`](https://github.com/mlightcad/libredwg-web). También usa
[web-ifc](https://github.com/ThatOpen/engine_web-ifc) (MPL-2.0),
[three.js](https://threejs.org) (MIT), [jsPDF](https://github.com/parallax/jsPDF) (MIT)
y la fuente Liberation Sans (SIL OFL 1.1). El archivo de prueba
`web/test/fixtures/example_2018.dwg` procede del conjunto de pruebas de LibreDWG.

DWG es el formato nativo de AutoCAD; esta aplicación no está afiliada a Autodesk ni a
buildingSMART.
