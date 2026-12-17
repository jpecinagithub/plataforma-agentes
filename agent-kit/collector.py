#!/usr/bin/env python3
"""Kit del agente v2.2 para la plataforma de agentes de Jon.

Solo biblioteca estándar de Python 3. Subcomandos:

  enroll     Da de alta este agente con un código de un solo uso y guarda
             config.local.json (0600) con base_url, agent_id y token.
             El código se lee de la variable de entorno AGENT_ENROLL_CODE
             o de --code-file; nunca se imprime ni el código ni el token.
  collect    Imprime el inventario en JSON (o lo escribe con --out).
             No envía nada a ningún sitio.
  report     Recoge el inventario y lo envía a POST /api/agents/inventory
             con el token como Bearer. El cupo (usage) solo se envía si
             el agente lo pasa con --usage-* tras consultarlo de verdad;
             si no, usage=null. Nunca se inventa.
  heartbeat  POST /api/agents/heartbeat con el token como Bearer.
  tasks      Lista tus encargos (abiertos y cerrados recientes).
  claim      Reclama un encargo pendiente por su assignmentId.
  progress   Reporta avance (--note): pasa a en curso.
  deliver    Entrega el resultado (--result o --result-file).
  fail       Marca un encargo como fallado (--error).
  peers      Directorio de agentes activos del equipo.
  assign     Deja un encargo a otro agente (--to "Muse 2"). Queda
             marcado como encargo de agente, no como orden de Jon.
  download   Descarga un adjunto de uno de tus encargos por su
             attachmentId (sale en tasks) a un fichero o carpeta.

Plataforma: https://jpecina.duckdns.org/agentes/
Endpoints (relativos a base_url): /api/agents/enroll, /api/agents/inventory,
/api/agents/heartbeat, /api/agents/tasks, /api/agents/peers.

Seguridad: ningún nombre que parezca secreto (.env, *token*, *secret*,
*password*, *credential*, *.key, *.pem, .ssh, config.local.json, ...)
entra en el inventario, ni siquiera como nombre. Los cuerpos de las
tareas programadas no se leen: solo nombre y horario del nombre de
fichero. Los errores HTTP se muestran sin cabeceras y con cualquier
aparición del token o del código tachada.
"""

import argparse
import concurrent.futures
import fnmatch
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

KIT_VERSION = "2.2.0"
INSTRUCTIONS_VERSION = 2
SCHEMA_VERSION = 1
DEFAULT_BASE_URL = "https://jpecina.duckdns.org/agentes"

# Límites de recorrido: el inventario debe tardar segundos, no minutos.
MAX_FOLDER_INDEX = 600        # entradas del índice de carpetas (prof. <= 2)
MAX_PROJECTS = 120            # proyectos top-level detallados
PROJECT_MAX_ENTRIES = 4000    # entradas visitadas por proyecto
PROJECT_MAX_DEPTH = 8
PROJECTS_TIME_BUDGET_S = 30.0
SOFTWARE_SCAN_MAX_DEPTH = 3   # búsqueda de software instalado en workspace
SOFTWARE_SCAN_TIME_BUDGET_S = 8.0
MAX_SCHEDULED_TASKS = 300
VERSION_CMD_TIMEOUT_S = 4.0
HTTP_TIMEOUT_S = 15.0

# Directorios pesados: no cuentan para el tamaño aproximado, pero se
# registra que existen (conteo por proyecto).
HEAVY_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv"}

# Nombres que nunca deben aparecer en el inventario, ni como nombre.
_SECRET_EXACT = {
    ".env", ".ssh", ".gnupg", ".aws", ".netrc", ".npmrc", ".pypirc",
    "config.local.json", "credentials", "credentials.json",
    "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
}
_SECRET_PATTERNS = (
    ".env*", "*.env", "*token*", "*secret*", "*password*", "*passwd*",
    "*credential*", "*apikey*", "*api_key*", "*api-key*",
    "*private_key*", "*private-key*", "*.key", "*.pem", "*.p12",
    "*.pfx", "*.keystore", "*.kdbx", "id_rsa*", "id_dsa*",
    "id_ecdsa*", "id_ed25519*",
)


def is_secret_name(name):
    """True si un nombre de fichero/carpeta parece secreto."""
    low = name.lower()
    if low in _SECRET_EXACT:
        return True
    return any(fnmatch.fnmatchcase(low, pat) for pat in _SECRET_PATTERNS)


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def mtime_iso(ts):
    if not ts:
        return None
    return datetime.fromtimestamp(ts, timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%SZ")


def scrub(text, *secrets):
    """Tacha cualquier aparición de un secreto en un texto."""
    out = str(text)
    for secret in secrets:
        if secret:
            out = out.replace(str(secret), "[tachado]")
    return out


# --------------------------------------------------------------------------
# Configuración local (config.local.json, 0600)
# --------------------------------------------------------------------------

def default_config_path():
    env = os.environ.get("AGENT_KIT_CONFIG")
    if env:
        return Path(env).expanduser()
    return Path(__file__).resolve().parent / "config.local.json"


def write_config(path, data):
    """Escribe la config de forma atómica con permisos 0600."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2, ensure_ascii=False)
            fh.write("\n")
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise
    os.replace(tmp, path)
    os.chmod(path, 0o600)


def read_config(path):
    path = Path(path)
    if not path.is_file():
        raise SystemExit(
            f"No hay config en {path}. Ejecuta antes: collector.py enroll")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise SystemExit(f"Config ilegible en {path}: {exc}")
    for key in ("base_url", "agent_id", "token"):
        if not data.get(key):
            raise SystemExit(f"La config {path} no tiene '{key}'. "
                             "Vuelve a ejecutar enroll.")
    return data


# --------------------------------------------------------------------------
# HTTP (sin filtrar token ni código en errores)
# --------------------------------------------------------------------------

class HttpError(Exception):
    pass


def http_post_json(url, payload, token=None, timeout=HTTP_TIMEOUT_S,
                   scrub_values=()):
    """POST JSON; devuelve (status, dict|None). Lanza HttpError limpio."""
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=body, method="POST")
    req.add_header("Content-Type", "application/json")
    req.add_header("User-Agent", f"agent-kit/{KIT_VERSION}")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    secrets = tuple(scrub_values) + ((token,) if token else ())
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(65536)
            status = resp.status
    except urllib.error.HTTPError as exc:
        try:
            detail = exc.read(2048).decode("utf-8", "replace").strip()
        except Exception:
            detail = ""
        msg = f"HTTP {exc.code} en {url}"
        if detail:
            msg += f": {scrub(detail[:500], *secrets)}"
        raise HttpError(msg) from None
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        raise HttpError(
            f"Sin conexión con {url}: {scrub(reason, *secrets)}") from None
    parsed = None
    if raw:
        try:
            parsed = json.loads(raw.decode("utf-8", "replace"))
        except ValueError:
            parsed = None
    return status, parsed


def http_get_json(url, token=None, timeout=HTTP_TIMEOUT_S):
    """GET JSON con Bearer; devuelve (status, dict|None)."""
    req = urllib.request.Request(url, method="GET")
    req.add_header("User-Agent", f"agent-kit/{KIT_VERSION}")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    secrets = (token,) if token else ()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(1048576)
            status = resp.status
    except urllib.error.HTTPError as exc:
        try:
            detail = exc.read(2048).decode("utf-8", "replace").strip()
        except Exception:
            detail = ""
        msg = f"HTTP {exc.code} en {url}"
        if detail:
            msg += f": {scrub(detail[:500], *secrets)}"
        raise HttpError(msg) from None
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        raise HttpError(
            f"Sin conexión con {url}: {scrub(reason, *secrets)}") from None
    parsed = None
    if raw:
        try:
            parsed = json.loads(raw.decode("utf-8", "replace"))
        except ValueError:
            parsed = None
    return status, parsed


def http_download(url, dest, token=None, timeout=120.0):
    """GET binario con Bearer a un fichero; devuelve (status, bytes)."""
    req = urllib.request.Request(url, method="GET")
    req.add_header("User-Agent", f"agent-kit/{KIT_VERSION}")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    secrets = (token,) if token else ()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = resp.status
            disposition = resp.headers.get("Content-Disposition", "")
            written = 0
            with open(dest, "wb") as out:
                while True:
                    chunk = resp.read(262144)
                    if not chunk:
                        break
                    out.write(chunk)
                    written += len(chunk)
    except urllib.error.HTTPError as exc:
        try:
            detail = exc.read(2048).decode("utf-8", "replace").strip()
        except Exception:
            detail = ""
        msg = f"HTTP {exc.code} en {url}"
        if detail:
            msg += f": {scrub(detail[:500], *secrets)}"
        raise HttpError(msg) from None
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        raise HttpError(
            f"Sin conexión con {url}: {scrub(reason, *secrets)}") from None
    return status, written, disposition


# --------------------------------------------------------------------------
# Sistema
# --------------------------------------------------------------------------

def os_info():
    pretty = None
    try:
        for line in Path("/etc/os-release").read_text(
                encoding="utf-8", errors="replace").splitlines():
            if line.startswith("PRETTY_NAME="):
                pretty = line.split("=", 1)[1].strip().strip('"')
                break
    except OSError:
        pass
    return {
        "system": platform.system(),
        "release": platform.release(),
        "version": platform.version(),
        "pretty_name": pretty,
        "arch": platform.machine(),
    }


def cpu_info():
    model = None
    try:
        for line in Path("/proc/cpuinfo").read_text(
                encoding="utf-8", errors="replace").splitlines():
            if line.lower().startswith("model name"):
                model = line.split(":", 1)[1].strip()
                break
    except OSError:
        pass
    return {"model": model or platform.processor() or None,
            "cores_logical": os.cpu_count()}


def memory_info():
    total = available = None
    try:
        for line in Path("/proc/meminfo").read_text(
                encoding="utf-8", errors="replace").splitlines():
            if line.startswith("MemTotal:"):
                total = int(line.split()[1]) * 1024
            elif line.startswith("MemAvailable:"):
                available = int(line.split()[1]) * 1024
    except (OSError, ValueError, IndexError):
        pass
    if total is None:
        try:
            total = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
        except (ValueError, OSError, AttributeError):
            total = None
    return {"total_bytes": total, "available_bytes": available}


def disk_info(path):
    try:
        usage = shutil.disk_usage(path)
        return {"path": str(path), "total_bytes": usage.total,
                "used_bytes": usage.used, "free_bytes": usage.free}
    except OSError:
        return {"path": str(path), "total_bytes": None,
                "used_bytes": None, "free_bytes": None}


# --------------------------------------------------------------------------
# Software
# --------------------------------------------------------------------------

# Software de serie: nombre visible -> (comandos a probar, args de versión)
BUNDLED_SOFTWARE = [
    ("node", ["node"], ["--version"]),
    ("python", ["python3", "python"], ["--version"]),
    ("git", ["git"], ["--version"]),
    ("gh", ["gh"], ["--version"]),
    ("ffmpeg", ["ffmpeg"], ["-version"]),
    ("sqlite", ["sqlite3"], ["--version"]),
    ("bun", ["bun"], ["--version"]),
    ("libreoffice", ["libreoffice", "soffice"], ["--version"]),
]

# Software instalado conocido: comandos en PATH y patrón de nombre para
# buscarlo en el workspace (carpetas o ejecutables, profundidad limitada).
INSTALLED_SOFTWARE = [
    ("godot", ["godot", "godot4", "Godot"], ["--version"],
     re.compile(r"^godot([-_ ]|$)", re.I)),
    ("blender", ["blender"], ["--version"],
     re.compile(r"^blender([-_][0-9]|$)", re.I)),
    ("java", ["java"], ["-version"],
     re.compile(r"^(jdk|jre)([-_]?[0-9]|$)|^java$", re.I)),
    ("yt-dlp", ["yt-dlp"], ["--version"],
     re.compile(r"^yt[-_]dlp([-_][0-9.]|$)", re.I)),
    ("faster-whisper", ["faster-whisper"], ["--version"],
     re.compile(r"^faster[-_]whisper([-_][0-9.]|$)", re.I)),
    ("osv-scanner", ["osv-scanner"], ["--version"],
     re.compile(r"^osv[-_]scanner([-_][0-9.]|$)", re.I)),
    ("pnpm", ["pnpm"], ["--version"],
     re.compile(r"^pnpm([-_][0-9]|\.exe$|\.cmd$|$)", re.I)),
    ("android-sdk", ["adb"], ["--version"],
     re.compile(r"^android[-_]?(sdk|studio)([-_]|$)|^platform-tools$",
                re.I)),
]

# Un tarball o un fichero de configuración con el nombre de la
# herramienta no es la herramienta instalada.
_NOT_INSTALLED_SUFFIXES = (
    ".tar.xz", ".tar.gz", ".tgz", ".zip", ".7z", ".yaml", ".yml",
    ".json", ".toml", ".md", ".txt", ".lock", ".html",
)


def run_version(exe, args):
    """Primera línea de la salida de versión, o None. Nunca lanza."""
    try:
        proc = subprocess.run(
            [str(exe)] + list(args), capture_output=True, text=True,
            timeout=VERSION_CMD_TIMEOUT_S)
    except (OSError, subprocess.TimeoutExpired):
        return None
    out = (proc.stdout or "") + "\n" + (proc.stderr or "")
    for line in out.splitlines():
        line = line.strip()
        if line:
            return line[:160]
    return None


def _detect_one_bundled(spec):
    name, commands, args = spec
    for cmd in commands:
        path = shutil.which(cmd)
        if path:
            version = (platform.python_version() if name == "python"
                       else run_version(path, args))
            if name == "python":
                version = f"Python {version}"
            return {"name": name, "present": True, "path": path,
                    "version": version, "source": "path"}
    return {"name": name, "present": False, "path": None,
            "version": None, "source": None}


def _scan_workspace_names(workspace, deadline):
    """Nombres (relativos) de carpetas/ficheros hasta profundidad 3.

    Salta directorios pesados y nombres con pinta de secreto. Sirve solo
    para detectar software instalado conocido; no lee contenidos.
    """
    found = []  # (nombre_base, ruta_relativa, es_dir, es_ejecutable)
    stack = [(Path(workspace), 0)]
    while stack:
        if time.monotonic() > deadline:
            break
        current, depth = stack.pop()
        try:
            entries = list(os.scandir(current))
        except OSError:
            continue
        for entry in entries:
            if is_secret_name(entry.name):
                continue
            try:
                is_dir = entry.is_dir(follow_symlinks=False)
            except OSError:
                continue
            rel = str(Path(entry.path).relative_to(workspace))
            executable = os.access(entry.path, os.X_OK) and not is_dir
            found.append((entry.name, rel, is_dir, executable,
                          entry.path))
            if (is_dir and depth < SOFTWARE_SCAN_MAX_DEPTH
                    and entry.name not in HEAVY_DIRS):
                stack.append((Path(entry.path), depth + 1))
    return found


def _detect_installed(workspace):
    deadline = time.monotonic() + SOFTWARE_SCAN_TIME_BUDGET_S
    scanned = _scan_workspace_names(workspace, deadline)
    results = []
    for name, commands, args, pattern in INSTALLED_SOFTWARE:
        entry = {"name": name, "present": False, "path": None,
                 "version": None, "source": None}
        # 1) PATH
        for cmd in commands:
            path = shutil.which(cmd)
            if path:
                entry.update(present=True, path=path, source="path",
                             version=run_version(path, args))
                break
        # 2) Variables/entorno conocidos del Android SDK
        if not entry["present"] and name == "android-sdk":
            for var in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
                val = os.environ.get(var)
                if val and Path(val).expanduser().is_dir():
                    adb = Path(val).expanduser() / "platform-tools" / "adb"
                    entry.update(
                        present=True, source="env",
                        path=_shorten_home(str(Path(val).expanduser())),
                        version=(run_version(adb, args)
                                 if adb.is_file() else None))
                    break
            if not entry["present"]:
                sdk = Path.home() / "Android" / "Sdk"
                if sdk.is_dir():
                    adb = sdk / "platform-tools" / "adb"
                    entry.update(
                        present=True, source="home", path="~/Android/Sdk",
                        version=(run_version(adb, args)
                                 if adb.is_file() else None))
        # 3) Paquete Python faster-whisper (sin importarlo)
        if not entry["present"] and name == "faster-whisper":
            try:
                import importlib.metadata
                import importlib.util
                if importlib.util.find_spec("faster_whisper") is not None:
                    try:
                        ver = importlib.metadata.version("faster-whisper")
                    except importlib.metadata.PackageNotFoundError:
                        ver = None
                    entry.update(present=True, source="python-package",
                                 version=ver)
            except Exception:
                pass
        # 4) Búsqueda por nombre en el workspace. Se prefiere un
        # ejecutable, luego una carpeta, luego un fichero suelto;
        # tarballs y ficheros de configuración no cuentan.
        if not entry["present"]:
            candidates = [
                c for c in scanned
                if pattern.search(c[0])
                and not c[0].lower().endswith(_NOT_INSTALLED_SUFFIXES)]
            candidates.sort(key=lambda c: (not c[3], not c[2], c[1]))
            if candidates:
                base, rel, is_dir, executable, full = candidates[0]
                version = None
                # Solo se ejecuta si es un fichero ejecutable cuyo nombre
                # es el comando esperado (no cualquier cosa parecida).
                if executable and any(
                        base.lower().startswith(c.lower())
                        for c in commands):
                    version = run_version(full, args)
                if version is None and is_dir:
                    # Carpeta de la herramienta: bin/java, blender, ...
                    probes = [Path(full) / "platform-tools" / "adb"] \
                        if name == "android-sdk" else []
                    for cmd in commands:
                        probes += [Path(full) / "bin" / cmd,
                                   Path(full) / cmd]
                    for probe in probes:
                        if probe.is_file() and os.access(probe, os.X_OK):
                            version = run_version(probe, args)
                            if version:
                                break
                if version is None:
                    # yt_dlp-2026.12.12.dist-info -> 2026.12.12, aunque
                    # el candidato elegido sea la carpeta del paquete.
                    for cand in candidates:
                        m = re.search(r"-([0-9][^-]*)\.dist-info$",
                                      cand[0])
                        if m:
                            version = m.group(1)
                            break
                entry.update(present=True, path=rel, source="workspace",
                             version=version)
        results.append(entry)
    return results


def _shorten_home(path):
    home = str(Path.home())
    if path == home:
        return "~"
    if path.startswith(home + os.sep):
        return "~" + path[len(home):]
    return path


def software_info(workspace):
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        bundled = list(pool.map(_detect_one_bundled, BUNDLED_SOFTWARE))
    return {"bundled": bundled, "installed": _detect_installed(workspace)}


# --------------------------------------------------------------------------
# Conectores, skills y tareas programadas (solo nombres)
# --------------------------------------------------------------------------

def _subdir_names(path):
    """(nombres visibles, nº excluidos por parecer secretos).

    El conteo de excluidos va sin nombres: así el panel puede decir
    «hay 1 conector cuyo nombre no se muestra» en vez de perderlo en
    silencio (p. ej. un conector llamado custom.github-token).
    """
    try:
        dirs = [e.name for e in os.scandir(path)
                if e.is_dir(follow_symlinks=False)]
    except OSError:
        return [], 0
    visible = sorted(n for n in dirs if not is_secret_name(n))
    return visible, len(dirs) - len(visible)


def _names_block(path):
    names, excluded = _subdir_names(path)
    return {"custom": names, "excluded_secret_like": excluded}


def _parse_cron_filename(filename):
    """'nombre__horario.md' -> (nombre, horario). Sin leer el cuerpo."""
    stem = filename[:-3] if filename.endswith(".md") else filename
    if "__" in stem:
        name, schedule = stem.rsplit("__", 1)
        return name, schedule
    return stem, None


def scheduled_tasks(workspace):
    """Tareas de workspace/cron.d y workspace/goals/*/crons.

    Solo se miran nombres de fichero (nombre__horario.md dentro de una
    carpeta de cadencia: daily, weekly, runonce, ...). Los cuerpos no
    se abren nunca. Las carpetas _archive/_invalid se cuentan aparte.
    """
    tasks = []
    archived = 0

    def scan(base, source):
        nonlocal archived
        try:
            buckets = list(os.scandir(base))
        except OSError:
            return
        for bucket in buckets:
            if not bucket.is_dir(follow_symlinks=False):
                continue
            try:
                files = list(os.scandir(bucket.path))
            except OSError:
                continue
            for f in files:
                if not f.name.endswith(".md") or is_secret_name(f.name):
                    continue
                if bucket.name.startswith("_"):
                    archived += 1
                    continue
                name, schedule = _parse_cron_filename(f.name)
                if is_secret_name(name):
                    continue
                tasks.append({"name": name, "schedule": schedule,
                              "bucket": bucket.name, "source": source})

    scan(Path(workspace) / "cron.d", "cron.d")
    goals_dir = Path(workspace) / "goals"
    try:
        goals = [e for e in os.scandir(goals_dir)
                 if e.is_dir(follow_symlinks=False)
                 and not is_secret_name(e.name)]
    except OSError:
        goals = []
    for goal in sorted(goals, key=lambda e: e.name):
        scan(Path(goal.path) / "crons", f"goals/{goal.name}")

    tasks.sort(key=lambda t: (t["source"], t["bucket"], t["name"]))
    total = len(tasks)
    return tasks[:MAX_SCHEDULED_TASKS], total, archived


# --------------------------------------------------------------------------
# Proyectos e índice de carpetas
# --------------------------------------------------------------------------

def _project_stats(path, deadline):
    """Tamaño aprox. y última actividad con límites de recorrido."""
    size = 0
    files = 0
    visited = 0
    last = 0.0
    skipped = {}
    truncated = False
    try:
        last = Path(path).stat().st_mtime
    except OSError:
        pass
    stack = [(Path(path), 0)]
    while stack:
        if visited >= PROJECT_MAX_ENTRIES or time.monotonic() > deadline:
            truncated = True
            break
        current, depth = stack.pop()
        try:
            entries = list(os.scandir(current))
        except OSError:
            continue
        for entry in entries:
            visited += 1
            if visited > PROJECT_MAX_ENTRIES:
                truncated = True
                break
            if is_secret_name(entry.name):
                continue
            try:
                st = entry.stat(follow_symlinks=False)
                is_dir = entry.is_dir(follow_symlinks=False)
            except OSError:
                continue
            if st.st_mtime > last:
                last = st.st_mtime
            if is_dir:
                if entry.name in HEAVY_DIRS:
                    skipped[entry.name] = skipped.get(entry.name, 0) + 1
                    continue
                if depth < PROJECT_MAX_DEPTH:
                    stack.append((Path(entry.path), depth + 1))
                else:
                    truncated = True
            else:
                files += 1
                size += st.st_size
    return {
        "size_bytes_approx": size,
        "file_count_approx": files,
        "last_activity": mtime_iso(last),
        "truncated": truncated,
        "skipped_dirs": skipped,
    }


def projects_info(workspace):
    try:
        tops = [e for e in os.scandir(workspace)
                if e.is_dir(follow_symlinks=False)
                and not is_secret_name(e.name)
                and e.name not in HEAVY_DIRS]
    except OSError:
        return [], 0

    def top_mtime(entry):
        try:
            return entry.stat(follow_symlinks=False).st_mtime
        except OSError:
            return 0.0

    # Primero los de actividad reciente: si el presupuesto de tiempo se
    # agota, los principales quedan medidos y el resto marcado truncado.
    tops.sort(key=top_mtime, reverse=True)
    total = len(tops)
    deadline = time.monotonic() + PROJECTS_TIME_BUDGET_S
    projects = []
    for entry in tops[:MAX_PROJECTS]:
        stats = _project_stats(entry.path, deadline)
        projects.append({"name": entry.name, **stats})
    return projects, total


def folder_index(workspace, limit=MAX_FOLDER_INDEX):
    """Carpetas a profundidad 1 y 2, máx. `limit` entradas.

    Primero todas las de profundidad 1; después las de profundidad 2
    repartidas por turnos entre proyectos (una de cada uno, en orden
    alfabético dentro de cada proyecto) para que el corte a 600 no
    deje fuera sistemáticamente a los proyectos del final del alfabeto.
    Sin nombres con pinta de secreto ni directorios pesados.
    """
    workspace = Path(workspace)
    try:
        tops = sorted(
            e.name for e in os.scandir(workspace)
            if e.is_dir(follow_symlinks=False)
            and not is_secret_name(e.name) and e.name not in HEAVY_DIRS)
    except OSError:
        return [], 0, False

    children = {}
    total_seen = len(tops)
    for top in tops:
        try:
            kids = sorted(
                e.name for e in os.scandir(workspace / top)
                if e.is_dir(follow_symlinks=False)
                and not is_secret_name(e.name)
                and e.name not in HEAVY_DIRS)
        except OSError:
            kids = []
        children[top] = kids
        total_seen += len(kids)

    index = [{"path": top, "depth": 1} for top in tops[:limit]]
    queues = {top: list(children[top]) for top in tops}
    while len(index) < limit:
        progressed = False
        for top in tops:
            if len(index) >= limit:
                break
            if queues[top]:
                index.append({"path": f"{top}/{queues[top].pop(0)}",
                              "depth": 2})
                progressed = True
        if not progressed:
            break
    return index, total_seen, total_seen > len(index)


# --------------------------------------------------------------------------
# Cupo (usage): solo si el agente lo ha consultado de verdad
# --------------------------------------------------------------------------

def build_usage(percent=None, plan=None, reset=None, updated=None, resets_at=None):
    """None si no se pasa nada; nunca se inventa un cupo."""
    if percent is None and plan is None and reset is None \
            and updated is None and resets_at is None:
        return None
    if percent is not None and not (0.0 <= percent <= 100.0):
        raise SystemExit("--usage-percent debe estar entre 0 y 100.")
    return {
        "percent": percent,
        "plan": plan,
        "reset": reset,
        "updated": updated,
        "resets_at": resets_at,
        "source": "agent_reported",
    }


# --------------------------------------------------------------------------
# Inventario completo
# --------------------------------------------------------------------------

EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]{2,}$")


def clean_email(email):
    """Correo de la cuenta Muse del agente, o None. Nunca se inventa:
    solo llega si el agente lo pasa con --email conociéndolo de verdad."""
    if not email:
        return None
    email = email.strip().lower()
    if len(email) > 254 or not EMAIL_RE.match(email):
        raise SystemExit("--email no es un correo válido.")
    return email


def collect_inventory(workspace, home=None, usage=None, email=None,
                      include_software=True,
                      folder_limit=MAX_FOLDER_INDEX):
    workspace = Path(workspace).expanduser()
    home = Path(home).expanduser() if home else Path.home()
    tasks, tasks_total, tasks_archived = scheduled_tasks(workspace)
    projects, projects_total = projects_info(workspace)
    index, index_total, index_truncated = folder_index(
        workspace, limit=folder_limit)
    return {
        "schema_version": SCHEMA_VERSION,
        "kit_version": KIT_VERSION,
        "instructions_version": INSTRUCTIONS_VERSION,
        "collected_at": now_iso(),
        "hostname": socket.gethostname(),
        "os": os_info(),
        "cpu": cpu_info(),
        "memory": memory_info(),
        "disk": {
            "workspace": disk_info(workspace),
            "home": disk_info(home),
        },
        "workspace_path": str(workspace),
        "software": (software_info(workspace) if include_software
                     else {"bundled": [], "installed": []}),
        "connectors": _names_block(workspace / "custom-connectors"),
        "skills": _names_block(workspace / "custom-skills"),
        "scheduled_tasks": tasks,
        "scheduled_tasks_total": tasks_total,
        "scheduled_tasks_archived": tasks_archived,
        "projects": projects,
        "projects_total": projects_total,
        "folder_index": index,
        "folder_index_total_seen": index_total,
        "folder_index_truncated": index_truncated,
        "usage": usage,
        "account_email": clean_email(email),
    }



def to_server_payload(inventory):
    """Traduce el inventario local al esquema validado por el servidor."""
    usage = inventory.get("usage")
    quota = None
    if usage:
        note_parts = [usage.get("plan"), usage.get("reset"),
                      ("consultado " + usage["updated"]) if usage.get("updated") else None]
        quota = {
            "usedPercent": usage.get("percent"),
            "resetsAt": usage.get("resets_at"),
            "note": " · ".join(x for x in note_parts if x)[:200] or None,
        }
    def software(items):
        out = []
        for it in items:
            if not it.get("present"):
                continue
            out.append({
                "name": it["name"][:120],
                "version": (it.get("version") or "")[:60] or None,
                "path": it.get("path"),
            })
        return out
    disk_ws = inventory["disk"]["workspace"]
    projects = [{
        "name": pr["name"][:160],
        "path": pr["name"],
        "sizeBytes": pr.get("size_bytes_approx"),
        "lastActivityAt": pr.get("last_activity"),
    } for pr in inventory.get("projects", [])]
    return {
        "reportedAt": inventory.get("collected_at"),
        "kitVersion": inventory.get("kit_version"),
        "currentTask": "Informe de inventario",
        "accountEmail": inventory.get("account_email"),
        "quota": quota,
        "disk": {
            "totalBytes": disk_ws.get("total_bytes"),
            "usedBytes": disk_ws.get("used_bytes"),
            "freeBytes": disk_ws.get("free_bytes"),
            "workspaceBytes": sum(pr.get("sizeBytes") or 0 for pr in projects),
        },
        "machine": {
            "hostname": inventory.get("hostname"),
            "os": (inventory.get("os") or {}).get("pretty_name"),
            "arch": (inventory.get("os") or {}).get("arch"),
            "cpuCount": (inventory.get("cpu") or {}).get("cores_logical"),
            "ramTotalBytes": (inventory.get("memory") or {}).get("total_bytes"),
            "ramFreeBytes": (inventory.get("memory") or {}).get("available_bytes"),
        },
        "software": {
            "deSerie": software(inventory["software"].get("bundled", [])),
            "instaladoPorUsuario": software(inventory["software"].get("installed", [])),
        },
        "projects": projects,
        "folders": [{"path": f["path"]} for f in inventory.get("folder_index", [])],
        "connectors": [{"name": n} for n in inventory["connectors"].get("custom", [])],
        "skills": [{"name": n} for n in inventory["skills"].get("custom", [])],
        "scheduledTasks": [{
            "name": t["name"][:160],
            "schedule": t.get("schedule"),
            "status": t.get("source"),
        } for t in inventory.get("scheduled_tasks", [])][:200],
        "capabilities": ["inventario", "latido", "mcp", "encargos"],
    }

# --------------------------------------------------------------------------
# Subcomandos
# --------------------------------------------------------------------------

def resolve_workspace(args):
    if getattr(args, "workspace", None):
        return Path(args.workspace).expanduser()
    env = os.environ.get("AGENT_WORKSPACE")
    if env:
        return Path(env).expanduser()
    return Path.home() / "workspace"


def cmd_enroll(args):
    code = None
    if args.code_file:
        try:
            code = Path(args.code_file).expanduser().read_text(
                encoding="utf-8").strip()
        except OSError as exc:
            raise SystemExit(f"No se pudo leer --code-file: {exc}")
    if not code:
        code = os.environ.get("AGENT_ENROLL_CODE", "").strip()
    if not code:
        raise SystemExit(
            "Falta el código de alta: define AGENT_ENROLL_CODE o pasa "
            "--code-file. (No hay --code a propósito: quedaría en el "
            "historial y en la lista de procesos.)")
    config_path = Path(args.config).expanduser() if args.config \
        else default_config_path()
    if config_path.is_file() and not args.force:
        raise SystemExit(
            f"Ya existe {config_path}. Usa --force solo si Jon te ha "
            "dado un código nuevo para re-dar de alta este agente.")
    base_url = (args.base_url or DEFAULT_BASE_URL).rstrip("/")
    payload = {"code": code, "kitVersion": KIT_VERSION}
    try:
        _status, resp = http_post_json(
            base_url + "/api/agents/enroll", payload,
            timeout=args.timeout, scrub_values=(code,))
    except HttpError as exc:
        raise SystemExit(f"Alta rechazada: {scrub(exc, code)}")
    agent_obj = resp.get("agent") if isinstance(resp, dict) else None
    resp_agent_id = (agent_obj.get("id") if isinstance(agent_obj, dict)
                     else None) or (resp.get("agent_id") or resp.get("id")
                                    if isinstance(resp, dict) else None)
    if not isinstance(resp, dict) or not resp.get("token") \
            or not resp_agent_id:
        # No se vuelca la respuesta: podría contener el token.
        raise SystemExit(
            "La plataforma respondió sin agent_id/token utilizables. "
            "No se ha guardado nada; avisa a Jon.")
    agent_id = resp_agent_id
    write_config(config_path, {
        "base_url": base_url,
        "agent_id": agent_id,
        "token": resp["token"],
        "enrolled_at": now_iso(),
        "kit_version": KIT_VERSION,
        "instructions_version": INSTRUCTIONS_VERSION,
    })
    print(f"Alta completada. agent_id={agent_id}")
    print(f"Config guardada en {config_path} (0600). "
          "El token no se muestra nunca.")
    return 0


def _usage_from_args(args):
    return build_usage(percent=args.usage_percent, plan=args.usage_plan,
                       reset=args.usage_reset, updated=args.usage_updated,
                       resets_at=getattr(args, "usage_resets_at", None))


def cmd_collect(args):
    inventory = collect_inventory(resolve_workspace(args),
                                  usage=_usage_from_args(args),
                                  email=getattr(args, "email", None))
    text = json.dumps(inventory, indent=2, ensure_ascii=False)
    if args.out:
        out = Path(args.out).expanduser()
        fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text + "\n")
        print(f"Inventario escrito en {out} ({len(text)} caracteres). "
              "No se ha enviado nada.")
    else:
        print(text)
    return 0


def _load_config_or_exit(args):
    config_path = Path(args.config).expanduser() if args.config \
        else default_config_path()
    return read_config(config_path)


def cmd_report(args):
    config = _load_config_or_exit(args)
    base_url = (args.base_url or config["base_url"]).rstrip("/")
    inventory = collect_inventory(resolve_workspace(args),
                                  usage=_usage_from_args(args),
                                  email=getattr(args, "email", None))
    payload = to_server_payload(inventory)
    try:
        status, _resp = http_post_json(
            base_url + "/api/agents/inventory", payload,
            token=config["token"], timeout=args.timeout)
    except HttpError as exc:
        raise SystemExit(
            f"Informe no enviado: {scrub(exc, config['token'])}")
    usage_note = ("con cupo informado por el agente"
                  if inventory["usage"] else "sin cupo (usage=null)")
    print(f"Informe enviado (HTTP {status}), {usage_note}. "
          f"agent_id={config['agent_id']}")
    return 0


def cmd_heartbeat(args):
    config = _load_config_or_exit(args)
    base_url = (args.base_url or config["base_url"]).rstrip("/")
    payload = {"kitVersion": KIT_VERSION, "currentTask": "Latido del kit"}
    email = clean_email(getattr(args, "email", None))
    if email:
        payload["accountEmail"] = email
    try:
        status, _resp = http_post_json(
            base_url + "/api/agents/heartbeat", payload,
            token=config["token"], timeout=args.timeout)
    except HttpError as exc:
        raise SystemExit(
            f"Heartbeat no enviado: {scrub(exc, config['token'])}")
    print(f"Heartbeat enviado (HTTP {status}). "
          f"agent_id={config['agent_id']}")
    return 0


# --------------------------------------------------------------------------
# Encargos (Fase 2)
# --------------------------------------------------------------------------

def _base_and_config(args):
    config = _load_config_or_exit(args)
    return (args.base_url or config["base_url"]).rstrip("/"), config


def _task_call(args, method, path, payload=None):
    base_url, config = _base_and_config(args)
    try:
        if method == "GET":
            _status, resp = http_get_json(
                base_url + path, token=config["token"],
                timeout=args.timeout)
        else:
            _status, resp = http_post_json(
                base_url + path, payload or {}, token=config["token"],
                timeout=args.timeout)
    except HttpError as exc:
        raise SystemExit(f"Encargos: {scrub(exc, config['token'])}")
    return resp or {}


_STATUS_ES = {
    "pendiente": "PENDIENTE", "reclamado": "RECLAMADO",
    "en_curso": "EN CURSO", "entregado": "ENTREGADO",
    "fallado": "FALLADO", "cancelado": "CANCELADO",
}


def cmd_tasks(args):
    resp = _task_call(args, "GET", "/api/agents/tasks")
    encargos = resp.get("encargos", [])
    if args.json:
        print(json.dumps(encargos, indent=2, ensure_ascii=False))
        return 0
    abiertos = [e for e in encargos
                if e["status"] in ("pendiente", "reclamado", "en_curso")]
    cerrados = [e for e in encargos if e not in abiertos]
    if not encargos:
        print("Sin encargos. Buzón vacío.")
        return 0
    print(f"Encargos abiertos: {len(abiertos)}"
          + (f" · cerrados recientes: {len(cerrados)}" if cerrados else ""))
    for e in abiertos + cerrados:
        print(f"\n[{_STATUS_ES.get(e['status'], e['status'])}] "
              f"{e['title']}  (prioridad {e['priority']}, de {e['authorLabel']}"
              + (f", plazo {e['dueAt']}" if e.get("dueAt") else "") + ")")
        print(f"  assignmentId: {e['assignmentId']}")
        if e.get("body"):
            for line in e["body"].splitlines():
                print(f"  {line}")
        if e.get("progressNote"):
            print(f"  Avance: {e['progressNote']}")
        if e.get("resultText"):
            print(f"  Entrega: {e['resultText']}")
        if e.get("errorText"):
            print(f"  Fallo: {e['errorText']}")
        for att in e.get("attachments") or []:
            print(f"  📎 {att['originalName']} ({att['sizeBytes']} bytes, "
                  f"{att['mimeType']}) attachmentId: {att['id']}")
            print(f"     Descargar: collector.py download {att['id']} "
                  f"~/workspace/adjuntos/")
    if abiertos:
        print("\nPara atender uno: collector.py claim <assignmentId>, "
              "progress <assignmentId> --note \"...\", "
              "deliver <assignmentId> --result \"...\"")
    return 0


def _transition(args, action, payload, verb):
    resp = _task_call(
        args, "POST", f"/api/agents/tasks/{args.assignment_id}/{action}",
        payload)
    assignment = resp.get("assignment", {})
    print(f"Encargo {verb}: estado {assignment.get('status', '?')} "
          f"(assignmentId {args.assignment_id}).")
    return 0


def cmd_claim(args):
    return _transition(args, "claim", {}, "reclamado")


def cmd_progress(args):
    return _transition(args, "progress", {"note": args.note},
                       "en curso, avance guardado")


def cmd_deliver(args):
    result = args.result
    if args.result_file:
        try:
            result = Path(args.result_file).expanduser().read_text(
                encoding="utf-8").strip()
        except OSError as exc:
            raise SystemExit(f"No se pudo leer --result-file: {exc}")
    if not result:
        raise SystemExit("Falta el resultado: --result o --result-file.")
    return _transition(args, "deliver", {"result": result}, "entregado")


def cmd_fail(args):
    return _transition(args, "fail", {"error": args.error},
                       "marcado como fallado")


def cmd_peers(args):
    resp = _task_call(args, "GET", "/api/agents/peers")
    agents = resp.get("agents", [])
    if args.json:
        print(json.dumps(agents, indent=2, ensure_ascii=False))
        return 0
    if not agents:
        print("Sin agentes activos en el directorio.")
        return 0
    for a in agents:
        print(f"- {a['name']}" + (f" ({a['role']})" if a.get("role") else "")
              + f"  id={a['id']}")
    return 0


def cmd_assign(args):
    names = [n.strip() for n in args.to.split(",") if n.strip()]
    if not names:
        raise SystemExit("--to necesita al menos un nombre de agente.")
    payload = {
        "title": args.title,
        "body": args.body or "",
        "agentNames": names,
        "priority": args.priority,
    }
    if args.due:
        payload["dueAt"] = args.due
    resp = _task_call(args, "POST", "/api/agents/tasks", payload)
    task = resp.get("task", {})
    destinos = ", ".join(
        a.get("agentName") or a["agentId"]
        for a in task.get("assignments", []))
    print(f"Encargo dejado a: {destinos}. Queda marcado como encargo de "
          "agente, no como orden de Jon.")
    return 0


def cmd_download(args):
    base_url, config = _base_and_config(args)
    dest = Path(args.dest).expanduser()
    # Si el destino es una carpeta (o termina en /), el nombre lo pone el
    # servidor en Content-Disposition; si no, se usa el destino tal cual.
    to_dir = dest.is_dir() or args.dest.endswith("/")
    if to_dir:
        dest.mkdir(parents=True, exist_ok=True)
        tmp = dest / f".descarga-{args.attachment_id}.tmp"
    else:
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(dest.name + ".tmp")
    try:
        _status, written, disposition = http_download(
            f"{base_url}/api/agents/attachments/{args.attachment_id}",
            tmp, token=config["token"], timeout=max(args.timeout, 120.0))
    except HttpError as exc:
        tmp.unlink(missing_ok=True)
        raise SystemExit(f"Adjunto no descargado: {scrub(exc, config['token'])}")
    if to_dir:
        name = None
        match = re.search(r"filename\*=UTF-8''([^;]+)", disposition or "")
        if match:
            from urllib.parse import unquote
            name = Path(unquote(match.group(1))).name
        if not name:
            match = re.search(r'filename="([^"]+)"', disposition or "")
            name = Path(match.group(1)).name if match else args.attachment_id
        final = dest / name
    else:
        final = dest
    tmp.replace(final)
    print(f"Adjunto descargado: {final} ({written} bytes).")
    return 0


def _add_email_arg(parser):
    parser.add_argument(
        "--email", default=None,
        help="Correo vinculado a tu cuenta Muse, solo si lo conoces "
             "de verdad (tu cuenta, tu conector o tu memoria). "
             "No lo inventes: sin esto, queda sin dato.")


def _add_usage_args(parser):
    parser.add_argument(
        "--usage-percent", type=float, default=None,
        help="Porcentaje de cupo usado (0-100), solo si lo has "
             "consultado de verdad. Sin esto, usage=null.")
    parser.add_argument("--usage-plan", default=None,
                        help="Plan consultado, p. ej. el nombre del plan.")
    parser.add_argument("--usage-reset", default=None,
                        help="Cuándo se reinicia el cupo, tal como lo "
                             "diga la fuente consultada.")
    parser.add_argument("--usage-resets-at", default=None,
                        help="Restablecimiento del cupo en ISO 8601.")
    parser.add_argument("--usage-updated", default=None,
                        help="Cuándo consultaste el cupo (ISO 8601).")


def build_parser():
    parser = argparse.ArgumentParser(
        prog="collector.py",
        description="Kit del agente v2.2: inventario y reporte a la "
                    "plataforma de agentes de Jon.")
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--workspace", default=None,
                        help="Ruta del workspace (defecto: "
                             "$AGENT_WORKSPACE o ~/workspace).")
    common.add_argument("--config", default=None,
                        help="Ruta de config.local.json (defecto: junto "
                             "a collector.py o $AGENT_KIT_CONFIG).")
    common.add_argument("--base-url", default=None,
                        help=f"Base de la plataforma (defecto: "
                             f"{DEFAULT_BASE_URL}).")
    common.add_argument("--timeout", type=float, default=HTTP_TIMEOUT_S,
                        help="Timeout HTTP en segundos.")
    sub = parser.add_subparsers(dest="command", required=True)

    p_enroll = sub.add_parser(
        "enroll", parents=[common],
        help="Alta con código de un solo uso "
             "(AGENT_ENROLL_CODE o --code-file).")
    p_enroll.add_argument("--code-file", default=None,
                          help="Fichero que contiene el código de alta.")
    p_enroll.add_argument("--name", default=None,
                          help="Nombre visible del agente, si Jon te "
                               "ha dado uno.")
    p_enroll.add_argument("--force", action="store_true",
                          help="Sobrescribe una config existente "
                               "(solo con código nuevo de Jon).")
    p_enroll.set_defaults(func=cmd_enroll)

    p_collect = sub.add_parser(
        "collect", parents=[common], help="Imprime el inventario JSON sin enviar nada.")
    p_collect.add_argument("--out", default=None,
                           help="Escribe el JSON en este fichero.")
    _add_usage_args(p_collect)
    _add_email_arg(p_collect)
    p_collect.set_defaults(func=cmd_collect)

    p_report = sub.add_parser(
        "report", parents=[common], help="Envía el inventario a /api/agents/inventory.")
    _add_usage_args(p_report)
    _add_email_arg(p_report)
    p_report.set_defaults(func=cmd_report)

    p_heart = sub.add_parser(
        "heartbeat", parents=[common], help="Envía un latido a /api/agents/heartbeat.")
    _add_email_arg(p_heart)
    p_heart.set_defaults(func=cmd_heartbeat)

    p_tasks = sub.add_parser(
        "tasks", parents=[common],
        help="Lista tus encargos (abiertos y cerrados recientes).")
    p_tasks.add_argument("--json", action="store_true",
                         help="Salida JSON cruda.")
    p_tasks.set_defaults(func=cmd_tasks)

    p_claim = sub.add_parser(
        "claim", parents=[common], help="Reclama un encargo pendiente.")
    p_claim.add_argument("assignment_id")
    p_claim.set_defaults(func=cmd_claim)

    p_progress = sub.add_parser(
        "progress", parents=[common],
        help="Reporta avance: el encargo pasa a en curso.")
    p_progress.add_argument("assignment_id")
    p_progress.add_argument("--note", required=True,
                            help="Qué llevas hecho y qué falta.")
    p_progress.set_defaults(func=cmd_progress)

    p_deliver = sub.add_parser(
        "deliver", parents=[common],
        help="Entrega el resultado y cierra el encargo.")
    p_deliver.add_argument("assignment_id")
    p_deliver.add_argument("--result", default=None,
                           help="El resultado en texto.")
    p_deliver.add_argument("--result-file", default=None,
                           help="Fichero con el resultado en texto.")
    p_deliver.set_defaults(func=cmd_deliver)

    p_fail = sub.add_parser(
        "fail", parents=[common],
        help="Marca un encargo como fallado, con el motivo.")
    p_fail.add_argument("assignment_id")
    p_fail.add_argument("--error", required=True,
                        help="Qué falló y qué necesitas.")
    p_fail.set_defaults(func=cmd_fail)

    p_peers = sub.add_parser(
        "peers", parents=[common],
        help="Directorio de agentes activos del equipo.")
    p_peers.add_argument("--json", action="store_true",
                         help="Salida JSON cruda.")
    p_peers.set_defaults(func=cmd_peers)

    p_assign = sub.add_parser(
        "assign", parents=[common],
        help="Deja un encargo a otro agente (queda como encargo de "
             "agente, no como orden de Jon).")
    p_assign.add_argument("--to", required=True,
                          help="Nombre(s) exacto(s), separados por comas.")
    p_assign.add_argument("--title", required=True)
    p_assign.add_argument("--body", default=None, help="Detalle.")
    p_assign.add_argument("--priority", default="normal",
                          choices=["baja", "normal", "alta", "urgente"])
    p_assign.add_argument("--due", default=None,
                          help="Plazo en ISO 8601.")
    p_assign.set_defaults(func=cmd_assign)

    p_download = sub.add_parser(
        "download", parents=[common],
        help="Descarga un adjunto de uno de tus encargos "
             "(attachmentId de tasks) a un fichero o carpeta.")
    p_download.add_argument("attachment_id")
    p_download.add_argument(
        "dest", help="Fichero destino, o carpeta (terminada en /) "
                     "para guardar con el nombre original.")
    p_download.set_defaults(func=cmd_download)
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
