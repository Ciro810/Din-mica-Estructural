"""
Organizador de proyectos
========================

Vigila una carpeta "Bandeja de entrada". Cada archivo que dejes ahí se mueve
automáticamente a la subcarpeta de tu carpeta de proyectos que corresponde a
su tipo (PDF, Planos, Planillas, Modelos, ...).

Uso:
    python organizador.py            -> vigila la bandeja continuamente
    python organizador.py --una-vez  -> ordena lo que haya en la bandeja y termina
    python organizador.py --detener  -> detiene el organizador que está corriendo

La configuración (carpetas y tipos de archivo) está en config.json, junto a
este archivo. Se crea sola la primera vez que lo ejecutas.

Solo usa la biblioteca estándar de Python 3.8+: no hay que instalar nada.
"""

import argparse
import json
import logging
import os
import shutil
import signal
import sys
import time
from pathlib import Path

DIRECTORIO_SCRIPT = Path(__file__).resolve().parent
RUTA_CONFIG = DIRECTORIO_SCRIPT / "config.json"
RUTA_LOG = DIRECTORIO_SCRIPT / "organizador.log"
RUTA_PID = DIRECTORIO_SCRIPT / "organizador.pid"
RUTA_BLOQUEO = DIRECTORIO_SCRIPT / "organizador.lock"

CONFIG_POR_DEFECTO = {
    "carpeta_proyectos": "~/Documents/Proyectos",
    "bandeja_entrada": "~/Documents/Proyectos/_Bandeja de entrada",
    "intervalo_segundos": 2,
    "categoria_sin_clasificar": "Otros",
    "categoria_carpetas": "Carpetas",
    "categorias": {
        "PDF": [".pdf"],
        "Planos": [".dwg", ".dxf", ".dwf", ".dwt", ".rvt", ".rfa", ".ifc", ".skp"],
        "Modelos estructurales": [
            ".edb", ".e2k", ".$et",           # ETABS
            ".sdb", ".s2k", ".$2k",           # SAP2000
            ".fdb", ".f2k",                   # SAFE
            ".bdb", ".b2k",                   # CSiBridge
            ".rtd",                           # Robot
            ".mgb", ".mcb",                   # Midas
            ".tcl",                           # OpenSees
        ],
        "Registros sismicos": [".at2", ".vt2", ".dt2"],
        "Planillas": [".xlsx", ".xls", ".xlsm", ".xlsb", ".csv", ".ods"],
        "Documentos": [".docx", ".doc", ".odt", ".rtf", ".txt", ".md", ".tex"],
        "Presentaciones": [".pptx", ".ppt", ".odp", ".key"],
        "Imagenes": [".jpg", ".jpeg", ".png", ".gif", ".bmp", ".tif", ".tiff",
                     ".heic", ".webp", ".svg"],
        "Videos": [".mp4", ".mov", ".avi", ".mkv", ".wmv"],
        "Codigo": [".py", ".ipynb", ".m", ".mat", ".r", ".jl"],
        "Comprimidos": [".zip", ".rar", ".7z", ".gz", ".tar"],
    },
}

# Archivos temporales o del sistema que nunca se tocan.
SUFIJOS_TEMPORALES = (".tmp", ".crdownload", ".part", ".partial", ".download", ".lock")
NOMBRES_IGNORADOS = {"desktop.ini", "thumbs.db", ".ds_store"}

log = logging.getLogger("organizador")


# --------------------------------------------------------------------------
# Configuración
# --------------------------------------------------------------------------

def expandir_ruta(texto):
    return Path(os.path.expandvars(os.path.expanduser(texto)))


def cargar_config():
    if not RUTA_CONFIG.exists():
        RUTA_CONFIG.write_text(
            json.dumps(CONFIG_POR_DEFECTO, indent=4, ensure_ascii=False), encoding="utf-8"
        )
        print(f"Se creó la configuración en: {RUTA_CONFIG}")
        print("Revisa las carpetas que aparecen ahí y vuelve a ejecutar si quieres cambiarlas.\n")

    try:
        datos = json.loads(RUTA_CONFIG.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        sys.exit(
            f"ERROR: config.json tiene un error en la línea {e.lineno}, columna {e.colno}: {e.msg}\n"
            "Consejo: en las rutas usa / en vez de \\ (por ejemplo C:/Users/Juan/Proyectos)."
        )

    config = {**CONFIG_POR_DEFECTO, **datos}
    config["carpeta_proyectos"] = expandir_ruta(config["carpeta_proyectos"])
    config["bandeja_entrada"] = expandir_ruta(config["bandeja_entrada"])

    # Mapa extensión -> categoría (en minúsculas, siempre con punto).
    mapa = {}
    for categoria, extensiones in config["categorias"].items():
        for ext in extensiones:
            ext = ext.lower().strip()
            if not ext.startswith("."):
                ext = "." + ext
            if ext in mapa and mapa[ext] != categoria:
                log.warning("La extensión %s está en '%s' y en '%s'; se usará '%s'.",
                            ext, mapa[ext], categoria, categoria)
            mapa[ext] = categoria
    config["mapa_extensiones"] = mapa
    return config


# --------------------------------------------------------------------------
# Lógica de clasificación
# --------------------------------------------------------------------------

def debe_ignorarse(ruta):
    nombre = ruta.name.lower()
    return (
        nombre in NOMBRES_IGNORADOS
        or nombre.startswith("~$")      # archivos de bloqueo de Office
        or nombre.startswith(".")
        or nombre.endswith(SUFIJOS_TEMPORALES)
    )


def categoria_de(ruta, config):
    if ruta.is_dir():
        return config["categoria_carpetas"]
    return config["mapa_extensiones"].get(ruta.suffix.lower(), config["categoria_sin_clasificar"])


def destino_libre(carpeta, nombre):
    """Devuelve una ruta que no exista: informe.pdf -> informe (1).pdf -> informe (2).pdf ..."""
    destino = carpeta / nombre
    if not destino.exists():
        return destino
    base, ext = Path(nombre).stem, Path(nombre).suffix
    n = 1
    while True:
        destino = carpeta / f"{base} ({n}){ext}"
        if not destino.exists():
            return destino
        n += 1


def huella(ruta):
    """Tamaño y fecha de modificación; sirve para saber si un archivo se terminó de copiar."""
    try:
        if ruta.is_dir():
            total, cantidad, ultima = 0, 0, 0.0
            for sub in ruta.rglob("*"):
                st = sub.stat()
                total += st.st_size
                cantidad += 1
                ultima = max(ultima, st.st_mtime)
            return (total, cantidad, ultima)
        st = ruta.stat()
        return (st.st_size, st.st_mtime)
    except OSError:
        return None


def mover(ruta, config):
    categoria = categoria_de(ruta, config)
    carpeta_destino = config["carpeta_proyectos"] / categoria
    carpeta_destino.mkdir(parents=True, exist_ok=True)
    destino = destino_libre(carpeta_destino, ruta.name)
    try:
        shutil.move(str(ruta), str(destino))
    except PermissionError:
        # Lo tiene abierto otro programa (o aún se está copiando): se reintenta luego.
        return False
    except FileNotFoundError:
        return True  # alguien más lo movió/borró
    renombrado = "" if destino.name == ruta.name else f" (renombrado a '{destino.name}')"
    log.info("%s  ->  %s%s", ruta.name, categoria, renombrado)
    return True


# --------------------------------------------------------------------------
# Bucle principal
# --------------------------------------------------------------------------

def elementos_de_bandeja(bandeja):
    try:
        return [p for p in bandeja.iterdir() if not debe_ignorarse(p)]
    except FileNotFoundError:
        bandeja.mkdir(parents=True, exist_ok=True)
        return []


def ordenar_una_vez(config):
    """Mueve todo lo que hay en la bandeja ahora mismo (sin esperar estabilidad)."""
    movidos = 0
    for ruta in elementos_de_bandeja(config["bandeja_entrada"]):
        if mover(ruta, config):
            movidos += 1
        else:
            log.warning("No se pudo mover '%s' (¿está abierto en otro programa?).", ruta.name)
    log.info("Listo: %d elemento(s) ordenado(s).", movidos)


def vigilar(config):
    bandeja = config["bandeja_entrada"]
    intervalo = max(0.5, float(config["intervalo_segundos"]))
    vistos = {}  # ruta -> huella de la revisión anterior

    log.info("Vigilando: %s", bandeja)
    log.info("Destino:   %s", config["carpeta_proyectos"])
    log.info("Deja archivos en la bandeja y se ordenarán solos. Ctrl+C para salir.")

    while True:
        actuales = {}
        for ruta in elementos_de_bandeja(bandeja):
            h = huella(ruta)
            if h is None:
                continue
            # Solo se mueve cuando no cambió entre dos revisiones seguidas
            # (así no se mueve un archivo a medio copiar o descargar).
            if vistos.get(ruta) == h:
                if mover(ruta, config):
                    continue
            actuales[ruta] = h
        vistos = actuales
        time.sleep(intervalo)


# --------------------------------------------------------------------------
# Una sola instancia, y opción --detener
# --------------------------------------------------------------------------

def tomar_bloqueo():
    """Evita que corran dos organizadores al mismo tiempo. Devuelve el archivo abierto o None."""
    f = open(RUTA_BLOQUEO, "a+")
    try:
        if os.name == "nt":
            import msvcrt
            f.seek(0)
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        f.close()
        return None
    return f


def detener():
    try:
        pid = int(RUTA_PID.read_text().strip())
    except (FileNotFoundError, ValueError):
        print("No hay ningún organizador corriendo.")
        return
    try:
        os.kill(pid, signal.SIGTERM)
        print("Organizador detenido.")
    except OSError:
        print("No hay ningún organizador corriendo.")
    RUTA_PID.unlink(missing_ok=True)


def configurar_log():
    formato = logging.Formatter("%(asctime)s  %(message)s", datefmt="%Y-%m-%d %H:%M:%S")
    log.setLevel(logging.INFO)
    archivo = logging.FileHandler(RUTA_LOG, encoding="utf-8")
    archivo.setFormatter(formato)
    log.addHandler(archivo)
    if sys.stdout is not None:  # con pythonw no hay consola
        consola = logging.StreamHandler(sys.stdout)
        consola.setFormatter(formato)
        log.addHandler(consola)


def main():
    parser = argparse.ArgumentParser(description="Ordena por tipo los archivos de la bandeja de entrada.")
    parser.add_argument("--una-vez", action="store_true", help="ordenar lo que haya y terminar")
    parser.add_argument("--detener", action="store_true", help="detener el organizador en segundo plano")
    args = parser.parse_args()

    if args.detener:
        detener()
        return

    configurar_log()
    config = cargar_config()
    config["bandeja_entrada"].mkdir(parents=True, exist_ok=True)
    config["carpeta_proyectos"].mkdir(parents=True, exist_ok=True)

    if args.una_vez:
        ordenar_una_vez(config)
        return

    bloqueo = tomar_bloqueo()
    if bloqueo is None:
        log.info("El organizador ya está corriendo; no se abre otro.")
        return

    RUTA_PID.write_text(str(os.getpid()))
    try:
        vigilar(config)
    except KeyboardInterrupt:
        log.info("Organizador detenido.")
    finally:
        RUTA_PID.unlink(missing_ok=True)
        bloqueo.close()


if __name__ == "__main__":
    main()
