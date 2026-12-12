#!/usr/bin/env bash
# Launches the Android emulator (if needed), installs mobile deps (if needed),
# and runs the MacroStrategy Expo dev build.
#
# Works on Linux and macOS (including the stock bash 3.2 and Apple Silicon).
# Devnet only. No keys are read, printed or inlined: the CoinGecko key lives in
# api-rs, never in the app.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MOBILE_DIR="$SCRIPT_DIR/mobile"

# Local backends as seen from inside the Android emulator (default).
LOCAL_API_URL="http://10.0.2.2:8787"
LOCAL_SOCIAL_URL="http://10.0.2.2:8790"
DEFAULT_API_URL="$LOCAL_API_URL"
DEFAULT_SOCIAL_URL="$LOCAL_SOCIAL_URL"

API_URL="${EXPO_PUBLIC_API_URL:-$DEFAULT_API_URL}"
SOCIAL_URL="${EXPO_PUBLIC_SOCIAL_URL:-$DEFAULT_SOCIAL_URL}"
AVD_NAME="${AVD_NAME:-}"
AVD_API="${AVD_API:-36}"
METRO_ONLY=0
NO_EMULATOR=0
CREATE_AVD=0
CHECK_ONLY=0

log() { printf '[run-mobile] %s\n' "$*"; }
err() { printf '[run-mobile] Error: %s\n' "$*" >&2; }

usage() {
  cat <<EOF
Uso: ./run-mobile.sh [opciones]

Opciones:
  --api-url <url>     URL base de api-rs (env: EXPO_PUBLIC_API_URL)
                      Por defecto: $DEFAULT_API_URL
  --social-url <url>  URL base de social (env: EXPO_PUBLIC_SOCIAL_URL)
                      Por defecto: $DEFAULT_SOCIAL_URL
  --local             Usa api y social locales vistos desde el emulador
                      ($LOCAL_API_URL y $LOCAL_SOCIAL_URL)
  --avd <nombre>      AVD a iniciar (env: AVD_NAME; por defecto el primero)
  --create-avd        Instala la imagen del sistema y crea el AVD 'macrostrategy'
                      (arm64-v8a en Apple Silicon/aarch64, x86_64 en el resto)
  --metro-only        Solo emulador + Metro (npm run dev), sin compilar el APK
  --no-emulator       No inicia el emulador (dispositivo físico o emulador aparte)
  --check             Solo verifica herramientas y muestra qué falta
  -h, --help          Muestra esta ayuda

Variables: ANDROID_HOME, JAVA_HOME (JDK 17), AVD_NAME, AVD_API (default 36),
EMULATOR_LOG.
EOF
}

need_arg() {
  if [[ $# -lt 2 || -z "$2" ]]; then
    err "falta el valor después de $1"
    exit 2
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --api-url) need_arg "$@"; API_URL="$2"; shift 2 ;;
    --social-url) need_arg "$@"; SOCIAL_URL="$2"; shift 2 ;;
    --local) API_URL="$LOCAL_API_URL"; SOCIAL_URL="$LOCAL_SOCIAL_URL"; shift ;;
    --avd) need_arg "$@"; AVD_NAME="$2"; shift 2 ;;
    --create-avd) CREATE_AVD=1; shift ;;
    --metro-only) METRO_ONLY=1; shift ;;
    --no-emulator) NO_EMULATOR=1; shift ;;
    --check) CHECK_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) err "opción desconocida: $1"; usage >&2; exit 2 ;;
  esac
done

# --- URLs --------------------------------------------------------------------

check_url() {
  # $1 = flag name, $2 = value. http(s) only, no query or fragment.
  case "$2" in
    http://*|https://*) ;;
    *) err "$1 tiene que empezar con http:// o https:// (recibido: $2)"; exit 2 ;;
  esac
  case "$2" in
    *\?*|*\#*) err "$1 no puede llevar query ni fragmento (recibido: $2)"; exit 2 ;;
  esac
}
check_url --api-url "$API_URL"
check_url --social-url "$SOCIAL_URL"
API_URL="${API_URL%/}"
SOCIAL_URL="${SOCIAL_URL%/}"

# --- Platform ----------------------------------------------------------------

OS="$(uname -s)"
ARCH="$(uname -m)"
case "$ARCH" in
  arm64|aarch64) ABI="arm64-v8a" ;;
  *) ABI="x86_64" ;;
esac
SYSTEM_IMAGE="system-images;android-${AVD_API};google_apis;${ABI}"
TMP_BASE="${TMPDIR:-/tmp}"
TMP_BASE="${TMP_BASE%/}"
EMULATOR_LOG="${EMULATOR_LOG:-$TMP_BASE/longtail-emulator.log}"

# --- Android SDK -------------------------------------------------------------

if [[ -z "${ANDROID_HOME:-}" && -n "${ANDROID_SDK_ROOT:-}" ]]; then
  ANDROID_HOME="$ANDROID_SDK_ROOT"
fi
if [[ -z "${ANDROID_HOME:-}" ]]; then
  for candidate in "$HOME/Library/Android/sdk" "$HOME/Android/Sdk" "$HOME/Android/sdk"; do
    if [[ -d "$candidate" ]]; then
      ANDROID_HOME="$candidate"
      break
    fi
  done
fi
if [[ -z "${ANDROID_HOME:-}" ]]; then
  if [[ "$OS" == "Darwin" ]]; then
    ANDROID_HOME="$HOME/Library/Android/sdk"
  else
    ANDROID_HOME="$HOME/Android/Sdk"
  fi
fi
export ANDROID_HOME
export ANDROID_SDK_ROOT="$ANDROID_HOME"

SDKMANAGER=""
AVDMANAGER=""
for dir in "$ANDROID_HOME/cmdline-tools/latest/bin" "$ANDROID_HOME/tools/bin"; do
  if [[ -z "$SDKMANAGER" && -x "$dir/sdkmanager" ]]; then
    SDKMANAGER="$dir/sdkmanager"
    AVDMANAGER="$dir/avdmanager"
  fi
done
if [[ -z "$SDKMANAGER" ]]; then
  # cmdline-tools installed under a version directory instead of "latest".
  for dir in "$ANDROID_HOME"/cmdline-tools/*/bin; do
    if [[ -x "$dir/sdkmanager" ]]; then
      SDKMANAGER="$dir/sdkmanager"
      AVDMANAGER="$dir/avdmanager"
      break
    fi
  done
fi

export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"

# --- JDK 17 ------------------------------------------------------------------

java_major() {
  # Prints the major version of the java binary in $1, or nothing.
  local line
  line="$("$1" -version 2>&1 | head -n 1)" || return 0
  printf '%s\n' "$line" | sed -n 's/.*version "\(1\.\)\{0,1\}\([0-9][0-9]*\).*/\2/p'
}

is_jdk17() {
  [[ -n "$1" && -x "$1/bin/java" && "$(java_major "$1/bin/java")" == "17" ]]
}

find_jdk17() {
  local candidate
  if [[ -n "${JAVA_HOME:-}" ]] && is_jdk17 "$JAVA_HOME"; then
    printf '%s\n' "$JAVA_HOME"
    return 0
  fi
  if [[ "$OS" == "Darwin" && -x /usr/libexec/java_home ]]; then
    candidate="$(/usr/libexec/java_home -v 17 2>/dev/null || true)"
    if is_jdk17 "$candidate"; then
      printf '%s\n' "$candidate"
      return 0
    fi
  fi
  for candidate in \
    "$HOME"/.jdk/jdk-17* \
    /opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home \
    /usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home \
    /Library/Java/JavaVirtualMachines/*17*/Contents/Home \
    /usr/lib/jvm/*17* \
    "/Applications/Android Studio.app/Contents/jbr/Contents/Home" \
    /opt/android-studio/jbr \
    "$HOME/android-studio/jbr"; do
    if is_jdk17 "$candidate"; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 0
}

JDK17="$(find_jdk17)"
if [[ -n "$JDK17" ]]; then
  export JAVA_HOME="$JDK17"
  export PATH="$JAVA_HOME/bin:$PATH"
fi

# --- Requirements ------------------------------------------------------------

MISSING=""
add_missing() { MISSING="${MISSING}$1"$'\n'; }

hint_node() {
  if [[ "$OS" == "Darwin" ]]; then
    add_missing "- Node.js 22 y npm:
    brew install node@22 && brew link --overwrite node@22"
  else
    add_missing "- Node.js 22 y npm (con nvm):
    curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
    nvm install 22"
  fi
}

hint_jdk() {
  if [[ "$OS" == "Darwin" ]]; then
    add_missing "- JDK 17 (JAVA_HOME):
    brew install --cask zulu@17
    export JAVA_HOME=\"\$(/usr/libexec/java_home -v 17)\""
  else
    add_missing "- JDK 17 (JAVA_HOME):
    sudo apt-get install -y openjdk-17-jdk
    export JAVA_HOME=/usr/lib/jvm/java-17-openjdk-\$(dpkg --print-architecture)"
  fi
}

hint_sdk_tools() {
  if [[ "$OS" == "Darwin" ]]; then
    add_missing "- Android SDK command-line tools en $ANDROID_HOME:
    Instalá Android Studio (brew install --cask android-studio), abrilo una vez
    y en Settings > Android SDK > SDK Tools marcá 'Android SDK Command-line Tools'.
    O sin Android Studio:
    brew install --cask android-commandlinetools
    export ANDROID_HOME=\"\$(brew --prefix)/share/android-commandlinetools\""
  else
    add_missing "- Android SDK command-line tools en $ANDROID_HOME:
    mkdir -p \"$ANDROID_HOME/cmdline-tools\" && cd \"$ANDROID_HOME/cmdline-tools\"
    curl -LO https://dl.google.com/android/repository/commandlinetools-linux-13114758_latest.zip
    unzip -q commandlinetools-linux-*_latest.zip && mv cmdline-tools latest"
  fi
}

sdkmanager_cmd() {
  if [[ -n "$SDKMANAGER" ]]; then
    printf '"%s"' "$SDKMANAGER"
  else
    printf '"%s/cmdline-tools/latest/bin/sdkmanager"' "$ANDROID_HOME"
  fi
}

avdmanager_cmd() {
  if [[ -n "$AVDMANAGER" ]]; then
    printf '"%s"' "$AVDMANAGER"
  else
    printf '"%s/cmdline-tools/latest/bin/avdmanager"' "$ANDROID_HOME"
  fi
}

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  hint_node
fi

# The native build (expo run:android) needs JDK 17. Metro alone does not.
if [[ "$METRO_ONLY" -eq 0 && -z "$JDK17" ]]; then
  hint_jdk
fi

if [[ ! -d "$ANDROID_HOME" ]]; then
  add_missing "- Android SDK: no existe $ANDROID_HOME. Exportá ANDROID_HOME si está en otro lado."
fi
if [[ -z "$SDKMANAGER" && ( "$CREATE_AVD" -eq 1 || ! -x "$ANDROID_HOME/emulator/emulator" || ! -x "$ANDROID_HOME/platform-tools/adb" ) ]]; then
  hint_sdk_tools
fi
if [[ ! ( "$METRO_ONLY" -eq 1 && "$NO_EMULATOR" -eq 1 ) ]] && ! command -v adb >/dev/null 2>&1; then
  add_missing "- adb (platform-tools):
    $(sdkmanager_cmd) \"platform-tools\""
fi
if [[ "$NO_EMULATOR" -eq 0 && ! -x "$ANDROID_HOME/emulator/emulator" ]]; then
  add_missing "- Android Emulator y la imagen del sistema ($ABI):
    $(sdkmanager_cmd) \"emulator\" \"$SYSTEM_IMAGE\""
fi

if [[ -n "$MISSING" ]]; then
  err "faltan herramientas. Instalá esto y volvé a correr ./run-mobile.sh:"
  printf '\n%s\n' "$MISSING" >&2
  exit 1
fi

log "SO: $OS $ARCH (ABI $ABI)"
log "ANDROID_HOME=$ANDROID_HOME"
if [[ -n "$JDK17" ]]; then
  log "JAVA_HOME=$JAVA_HOME"
fi

# --- AVD ---------------------------------------------------------------------

list_avds() {
  emulator -list-avds 2>/dev/null | grep -E '^[A-Za-z0-9._-]+$' || true
}

avd_exists() {
  local avds
  avds="$(list_avds)"
  grep -qx -- "$1" <<<"$avds"
}

if [[ "$NO_EMULATOR" -eq 0 && "$CREATE_AVD" -eq 1 ]]; then
  AVD_NAME="${AVD_NAME:-macrostrategy}"
  if avd_exists "$AVD_NAME"; then
    log "El AVD '$AVD_NAME' ya existe."
  else
    log "Instalando $SYSTEM_IMAGE (aceptá las licencias si las pide)..."
    yes | "$SDKMANAGER" --licenses >/dev/null 2>&1 || true
    "$SDKMANAGER" "platform-tools" "emulator" "$SYSTEM_IMAGE"
    log "Creando el AVD '$AVD_NAME'..."
    echo no | "$AVDMANAGER" create avd -n "$AVD_NAME" -k "$SYSTEM_IMAGE" -d pixel_7
  fi
fi

if [[ "$NO_EMULATOR" -eq 0 && -z "$AVD_NAME" ]]; then
  AVD_NAME="$(list_avds | head -n 1)"
fi

if [[ "$NO_EMULATOR" -eq 0 && -z "$AVD_NAME" ]]; then
  err "no hay ningún AVD. Crealo con:"
  {
    printf '\n  ./run-mobile.sh --create-avd\n\no a mano:\n\n'
    printf '  %s "emulator" "%s"\n' "$(sdkmanager_cmd)" "$SYSTEM_IMAGE"
    printf '  echo no | %s create avd -n macrostrategy -k "%s" -d pixel_7\n\n' "$(avdmanager_cmd)" "$SYSTEM_IMAGE"
  } >&2
  exit 1
fi

if [[ "$NO_EMULATOR" -eq 0 ]] && ! avd_exists "$AVD_NAME"; then
  err "no existe el AVD '$AVD_NAME'. Disponibles:"
  list_avds | sed 's/^/  /' >&2
  exit 1
fi

if [[ "$OS" == "Linux" && "$NO_EMULATOR" -eq 0 && ! -w /dev/kvm ]]; then
  log "Aviso: /dev/kvm no existe o no es escribible; el emulador va a ser muy lento o no va a arrancar."
  log "  sudo apt-get install -y qemu-kvm && sudo usermod -aG kvm \"\$USER\"  (y volvé a iniciar sesión)"
fi

if [[ "$CHECK_ONLY" -eq 1 ]]; then
  if [[ "$NO_EMULATOR" -eq 0 ]]; then
    log "AVD: $AVD_NAME"
  fi
  log "api:    $API_URL"
  log "social: $SOCIAL_URL"
  log "Todo listo."
  exit 0
fi

# --- Emulator ----------------------------------------------------------------

emulator_running() {
  adb devices | awk 'NR>1 && $1 ~ /^emulator-/ && $2 == "device" { found=1 } END { exit !found }'
}

if [[ "$NO_EMULATOR" -eq 1 ]]; then
  log "Sin emulador (--no-emulator)."
elif emulator_running; then
  log "Emulador ya activo."
else
  log "Iniciando el emulador '$AVD_NAME' (log: $EMULATOR_LOG)..."
  nohup emulator -avd "$AVD_NAME" -no-snapshot-load >"$EMULATOR_LOG" 2>&1 &
  EMULATOR_PID=$!

  log "Esperando a que Android termine de arrancar..."
  BOOT_TIMEOUT="${BOOT_TIMEOUT:-600}"
  SECONDS=0
  until [[ "$(adb -e shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == "1" ]]; do
    if ! kill -0 "$EMULATOR_PID" >/dev/null 2>&1; then
      err "el emulador se cerró. Revisá $EMULATOR_LOG"
      tail -n 20 "$EMULATOR_LOG" >&2 || true
      exit 1
    fi
    if [[ "$SECONDS" -ge "$BOOT_TIMEOUT" ]]; then
      err "Android no arrancó en ${BOOT_TIMEOUT}s. Revisá $EMULATOR_LOG"
      exit 1
    fi
    sleep 2
  done
  log "Emulador listo."
fi

# --- Local backend reminders -------------------------------------------------

port_open() {
  (echo >"/dev/tcp/127.0.0.1/$1") >/dev/null 2>&1
}

case "$API_URL" in
  http://10.0.2.2:8787*|http://localhost:8787*|http://127.0.0.1:8787*)
    adb reverse tcp:8787 tcp:8787 >/dev/null 2>&1 || true
    if ! port_open 8787; then
      log "Aviso: nada escucha en 127.0.0.1:8787. Levantá la API local: docker compose up -d --build api"
    fi
    ;;
esac
case "$SOCIAL_URL" in
  http://10.0.2.2:8790*|http://localhost:8790*|http://127.0.0.1:8790*)
    adb reverse tcp:8790 tcp:8790 >/dev/null 2>&1 || true
    if ! port_open 8790; then
      log "Aviso: nada escucha en 127.0.0.1:8790. Levantá social local: docker compose --profile social up -d --build social"
    fi
    ;;
esac

# --- App ---------------------------------------------------------------------

cd "$MOBILE_DIR"

# npm writes node_modules/.package-lock.json on install. If the lockfile is
# newer, the installed tree is stale (e.g. after a pull that added a module).
if [[ ! -f node_modules/.package-lock.json ]]; then
  log "Instalando dependencias en mobile/ (npm ci)..."
  npm ci
elif [[ package-lock.json -nt node_modules/.package-lock.json ]]; then
  log "package-lock.json cambió desde la última instalación; reinstalando (npm ci)..."
  npm ci
fi

export EXPO_PUBLIC_API_URL="$API_URL"
export EXPO_PUBLIC_SOCIAL_URL="$SOCIAL_URL"
log "EXPO_PUBLIC_API_URL=$EXPO_PUBLIC_API_URL"
log "EXPO_PUBLIC_SOCIAL_URL=$EXPO_PUBLIC_SOCIAL_URL"

if [[ "$METRO_ONLY" -eq 1 ]]; then
  log "Iniciando Metro en modo dev-client..."
  exec npm run dev
else
  log "Compilando e instalando la app en Android (expo run:android)..."
  exec npm run android
fi
