#!/data/data/com.termux/files/usr/bin/sh
# Remote Localhost - Termux installer.
#
# One-liner from the dashboard:
#   curl -fsSL "http://<pc>:8787/install.sh?token=<token>" | bash
#
# Manual:
#   bash install.sh --host 192.168.1.20 --token <token>
#   bash install.sh --url "wss://xxx.trycloudflare.com/tunnel?token=<token>"
#
# Options:
#   --host <host>       server host or IP (required unless baked in)
#   --url <ws-url>      WebSocket tunnel URL instead of --host/--port, for
#                       Cloudflare or any HTTPS proxy (wss://host/tunnel?token=…)
#   --token <token>     auth token (required unless baked in)
#   --port <port>       tunnel port (default 8788)
#   --http-port <port>  dashboard port used to download the client (default 8787)
#   --boot              also install a Termux:Boot autostart script
set -eu

RLH_HOST="${RLH_HOST:-}"
RLH_URL="${RLH_URL:-}"
RLH_TOKEN="${RLH_TOKEN:-}"
RLH_TUNNEL_PORT="${RLH_TUNNEL_PORT:-8788}"
RLH_HTTP_PORT="${RLH_HTTP_PORT:-8787}"
INSTALL_BOOT=0

die() {
  echo "error: $*" >&2
  exit 1
}

usage() {
  sed -n '2,18p' "$0" 2>/dev/null || true
}

# Accept "host", "host:port" or "http://host:port/" and keep just the host: the
# tunnel port comes from --port, the dashboard port from --http-port.
normalize_host() {
  _h=$(printf '%s' "$1" | tr -d '[:space:]')
  case "$_h" in
    http://*|https://*|tcp://*) _h=${_h#*://} ;;
  esac
  _h=${_h%%/*}
  if [ "$(printf '%s' "$_h" | tr -cd ':' | wc -c | tr -d ' ')" -eq 1 ]; then
    case "$_h" in
      *:[0-9]*) _h=${_h%%:*} ;;
      *:) _h=${_h%:} ;;
    esac
  fi
  printf '%s' "$_h"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --host)
      [ $# -ge 2 ] || die "--host needs a value"
      RLH_HOST="$2"
      shift 2
      ;;
    --url)
      [ $# -ge 2 ] || die "--url needs a value"
      RLH_URL="$2"
      shift 2
      ;;
    --token)
      [ $# -ge 2 ] || die "--token needs a value"
      RLH_TOKEN="$2"
      shift 2
      ;;    --port)
      [ $# -ge 2 ] || die "--port needs a value"
      RLH_TUNNEL_PORT="$2"
      shift 2
      ;;
    --http-port)
      [ $# -ge 2 ] || die "--http-port needs a value"
      RLH_HTTP_PORT="$2"
      shift 2
      ;;
    --boot)
      INSTALL_BOOT=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1"
      ;;
  esac
done

if [ -z "${PREFIX:-}" ] || [ ! -d "${PREFIX:-/nonexistent}" ]; then
  die "this installer must run inside Termux (PREFIX is not set)"
fi

HOST_INPUT=$RLH_HOST
RLH_URL=$(printf '%s' "$RLH_URL" | tr -d '[:space:]')

# Where to fetch client.py from: the WebSocket URL implies its origin.
CLIENT_BASE=""
if [ -n "$RLH_URL" ]; then
  case "$RLH_URL" in
    wss://*) CLIENT_BASE="https://${RLH_URL#wss://}" ;;
    ws://*) CLIENT_BASE="http://${RLH_URL#ws://}" ;;
    *) die "--url must start with ws:// or wss://" ;;
  esac
  CLIENT_BASE=${CLIENT_BASE%%/tunnel*}
  CLIENT_BASE=${CLIENT_BASE%%\?*}
  case "$RLH_TOKEN" in
    "") RLH_TOKEN=$(
      printf '%s' "$RLH_URL" | sed -n 's/.*[?&]token=\([^&]*\).*/\1/p'
    ) ;;
  esac
else
  RLH_HOST=$(normalize_host "$RLH_HOST")
fi

if [ -z "$RLH_TOKEN" ]; then
  die "--token is required (or run the one-liner from the dashboard)"
fi

if [ -z "$RLH_URL" ] && [ -z "$RLH_HOST" ]; then
  die "--host (or --url) is required (or run the one-liner from the dashboard)"
fi

case "$RLH_TUNNEL_PORT$RLH_HTTP_PORT" in
  *[!0-9]*|"") die "ports must be numeric" ;;
esac

echo ""
echo "  Remote Localhost - Termux setup"
echo "  -------------------------------"
if [ -n "$RLH_URL" ]; then
  echo "  server  ${RLH_URL%%\?*} (websocket tunnel)"
else
  echo "  server  $RLH_HOST (tunnel $RLH_TUNNEL_PORT, dashboard $RLH_HTTP_PORT)"
fi
if [ "$HOST_INPUT" != "$RLH_HOST" ]; then
  echo "  note    read host '$RLH_HOST' from '$HOST_INPUT'"
fi
echo ""

if ! command -v python3 >/dev/null 2>&1 && ! command -v python >/dev/null 2>&1; then
  echo "Installing Python..."
  pkg install -y python
fi

PYTHON_BIN=$(command -v python3 || command -v python)
[ -n "$PYTHON_BIN" ] || die "Python was not found after installation"

DATA_DIR="$HOME/.local/share/rlh"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/rlh"
mkdir -p "$DATA_DIR" "$CONFIG_DIR" "$PREFIX/bin"

TMP="$DATA_DIR/client.py.tmp"
COPIED=0
if [ -f "$0" ]; then
  SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd || true)
  if [ -n "${SCRIPT_DIR:-}" ] && [ -f "$SCRIPT_DIR/client.py" ]; then
    cp "$SCRIPT_DIR/client.py" "$TMP"
    COPIED=1
  fi
fi

if [ "$COPIED" -eq 0 ]; then
  echo "Downloading client..."
  if [ -n "$CLIENT_BASE" ]; then
    if ! curl -fsSL "$CLIENT_BASE/client.py" -o "$TMP"; then
      rm -f "$TMP"
      die "could not download client.py from $CLIENT_BASE"
    fi
  elif ! curl -fsSL "http://$RLH_HOST:$RLH_HTTP_PORT/client.py" -o "$TMP"; then
    rm -f "$TMP"
    die "could not download client.py - is the server running and reachable?"
  fi
fi

if [ ! -s "$TMP" ]; then
  rm -f "$TMP"
  die "the downloaded client is empty"
fi

mv "$TMP" "$DATA_DIR/client.py"

{
  echo "{"
  if [ -n "$RLH_URL" ]; then
    echo "  \"url\": \"$RLH_URL\","
  else
    echo "  \"host\": \"$RLH_HOST\","
  fi
  echo "  \"port\": $RLH_TUNNEL_PORT,"
  echo "  \"token\": \"$RLH_TOKEN\","
  echo "  \"bind\": \"127.0.0.1\""
  echo "}"
} > "$CONFIG_DIR/config.json"
chmod 600 "$CONFIG_DIR/config.json"

WRAPPER="$PREFIX/bin/rlh"
cat > "$WRAPPER" <<EOF
#!$PREFIX/bin/sh
exec "$PYTHON_BIN" "$DATA_DIR/client.py" "\$@"
EOF
chmod +x "$WRAPPER"

if [ "$INSTALL_BOOT" -eq 1 ]; then
  BOOT_DIR="$HOME/.termux/boot"
  mkdir -p "$BOOT_DIR"
  cat > "$BOOT_DIR/rlh.sh" <<EOF
#!$PREFIX/bin/sh
termux-wake-lock 2>/dev/null || true
exec "$PREFIX/bin/rlh" >> "$HOME/.rlh.log" 2>&1
EOF
  chmod +x "$BOOT_DIR/rlh.sh"
fi

echo ""
echo "  Installed."
echo "  client  $DATA_DIR/client.py"
echo "  config  $CONFIG_DIR/config.json"
echo "  command rlh"
echo ""
echo "  Test:   rlh --check"
echo "  Start:  rlh"
if [ "$INSTALL_BOOT" -eq 1 ]; then
  echo "  Boot:   ~/.termux/boot/rlh.sh (requires the Termux:Boot app)"
else
  echo "  Boot:   re-run with --boot to autostart after a reboot"
fi
echo ""
echo "  On this phone, open http://127.0.0.1:1101 (or any mapped port)."
echo "  Ports must be 1024 or higher — Android reserves the ports below that."
echo ""
