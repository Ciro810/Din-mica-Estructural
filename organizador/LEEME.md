# Organizador de proyectos (Windows)

Deja cualquier archivo en la carpeta **`_Bandeja de entrada`** y el programa lo mueve solo,
en un par de segundos, a la subcarpeta que corresponde según su tipo:

```
Documentos\Proyectos\
├── _Bandeja de entrada\      <- aquí sueltas los archivos
├── PDF\
├── Planos\                   .dwg .dxf .rvt .ifc ...
├── Modelos estructurales\    ETABS, SAP2000, SAFE, Robot, Midas, OpenSees
├── Registros sismicos\       .AT2 .VT2 .DT2 (PEER)
├── Planillas\                .xlsx .xls .csv ...
├── Documentos\               .docx .txt .tex ...
├── Presentaciones\  Imagenes\  Videos\  Codigo\  Comprimidos\
├── Carpetas\                 si sueltas una carpeta completa
└── Otros\                    todo lo que no reconoce
```

## Instalación (una sola vez)

1. Instala Python desde <https://www.python.org/downloads/> (marca **"Add python.exe to PATH"**).
   No hace falta instalar nada más.
2. Copia la carpeta `organizador` a tu PC (por ejemplo en `Documentos\organizador`).
3. Haz doble clic en **`Iniciar organizador.bat`**. La primera vez crea `config.json`
   y las carpetas en `Documentos\Proyectos`.

## Uso

| Archivo                          | Qué hace                                                        |
|----------------------------------|-----------------------------------------------------------------|
| `Iniciar organizador.bat`        | Lo inicia con una ventana donde ves lo que va moviendo.         |
| `Iniciar en segundo plano.bat`   | Lo inicia sin ventana.                                          |
| `Detener organizador.bat`        | Lo detiene.                                                     |
| `Ordenar ahora.bat`              | Ordena lo que haya en la bandeja y termina (sin quedarse vigilando). |

Todo lo que mueve queda anotado en `organizador.log`.

### Que arranque solo al prender el PC

1. Presiona `Win + R`, escribe `shell:startup` y Enter.
2. En la carpeta que se abre, crea un **acceso directo** a `Iniciar en segundo plano.bat`
   (clic derecho sobre el .bat → *Mostrar más opciones* → *Crear acceso directo*, y muévelo ahí).

## Detalles que ya resuelve

- **Archivos a medio copiar o descargar:** solo los mueve cuando dejaron de cambiar.
  Ignora `.crdownload`, `.part`, `.tmp` y los `~$archivo.docx` que crea Office.
- **Archivo abierto en otro programa:** lo reintenta hasta que se cierre.
- **Nombre repetido:** no sobrescribe nada; guarda `informe (1).pdf`, `informe (2).pdf`, etc.
- **Dos copias abiertas:** si ya está corriendo, no abre otra.

## Cambiar carpetas o tipos de archivo

Edita `config.json` con el Bloc de notas y reinicia el organizador:

```json
{
    "carpeta_proyectos": "~/Documents/Proyectos",
    "bandeja_entrada": "~/Documents/Proyectos/_Bandeja de entrada",
    "intervalo_segundos": 2,
    "categoria_sin_clasificar": "Otros",
    "categoria_carpetas": "Carpetas",
    "categorias": {
        "PDF": [".pdf"],
        "Planos": [".dwg", ".dxf"],
        "Memorias de calculo": [".mcd", ".xmcd", ".smath"]
    }
}
```

- `~` significa tu carpeta de usuario (`C:\Users\TuNombre`). También puedes poner rutas
  completas, **usando `/` en vez de `\`**: `"D:/Trabajo/Proyectos"`.
- Si tu carpeta Documentos está en OneDrive, usa por ejemplo `"~/OneDrive/Documentos/Proyectos"`.
- Para crear una categoría nueva, agrega una línea con su nombre y sus extensiones.
