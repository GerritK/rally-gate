#!/usr/bin/env bash
# One-shot installer for the server on a stock 64-bit Raspberry Pi OS Lite image
# (or another Debian with systemd).
# Usage: curl -fsSL https://github.com/GerritK/rally-gate/releases/latest/download/install-server-pi.sh | bash
# The release copy has RELEASE pinned to its tag and installs that release's
# standalone package; re-running a newer release's script updates to it. For
# development, a package made by scripts/package-standalone.js or by the
# "Standalone packages" workflow is installed from a file:
#   PACKAGE=rally-gate-<version>-linux-arm64.tar.gz bash install-server-pi.sh
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/GerritK/rally-gate.git}"
# Set by the release job on the copy it attaches (.github/workflows/standalone.yml).
RELEASE="${RELEASE:-}"
PACKAGE="${PACKAGE:-}"
# Root's: versions/<version>/, and `current` pointing to the one installed here.
INSTALL_DIR=/opt/rally-gate-server
# The service user's: the events, and the versions an update from the dashboard
# puts there. Only that user ever runs those.
SERVICE=rally-gate-server
DATA_DIR=/var/lib/$SERVICE

case "$(dpkg --print-architecture)" in
  arm64) TARGET=linux-arm64 ;;
  amd64) TARGET=linux-x64 ;;
  *) echo "The server needs the 64-bit version of Raspberry Pi OS." >&2; exit 1 ;;
esac

TEMP="$(mktemp -d)"
trap 'rm -rf "$TEMP"' EXIT

if [ -n "$PACKAGE" ]; then
  NAME="$(basename "$PACKAGE")"
elif [ -n "$RELEASE" ]; then
  NAME="rally-gate-${RELEASE#v}-$TARGET.tar.gz"
  PACKAGE="$TEMP/$NAME"
  echo "-- downloading $RELEASE --"
  curl -fsSL "${REPO_URL%.git}/releases/download/$RELEASE/release.json" -o "$TEMP/release.json"
  curl -fSL --progress-bar "${REPO_URL%.git}/releases/download/$RELEASE/$NAME" -o "$PACKAGE"
  # Without spaces and line breaks, each file is one {...}.
  SHA256="$(tr -d ' \n' <"$TEMP/release.json" | grep -oE '\{[^{}]*\}' | grep -F "\"name\":\"$NAME\"" | grep -oE '[0-9a-f]{64}')"
  echo "$SHA256  $PACKAGE" | sha256sum --check --quiet
else
  echo "Set RELEASE=<tag> or PACKAGE=<file>, see the top of this script." >&2
  exit 1
fi
VERSION="${NAME#rally-gate-}"
VERSION="${VERSION%"-$TARGET.tar.gz"}"
if [ "$NAME" != "rally-gate-$VERSION-$TARGET.tar.gz" ]; then
  echo "$NAME is no $TARGET package" >&2
  exit 1
fi

echo "-- installing $VERSION --"
id -u "$SERVICE" >/dev/null 2>&1 ||
  sudo useradd --system --user-group --no-create-home --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$SERVICE"
CODE_DIR="$INSTALL_DIR/versions/$VERSION"
# --no-same-owner: root's tar would give the files to the uid that packed them.
# Tried before anything running is touched: node and the SQLite addon are native.
sudo sh -c '
  set -e
  umask 022
  mkdir -p "$(dirname "$1")"
  rm -rf "$1.new"
  mkdir "$1.new"
  tar -xzf "$2" -C "$1.new" --strip-components=1 --no-same-owner --no-same-permissions
  cd "$1.new/app"
  sudo -u "$3" ./node -e "new (require(\"better-sqlite3\"))(\":memory:\")"
  rm -rf "$1"
  mv "$1.new" "$1"' sh "$CODE_DIR" "$PACKAGE" "$SERVICE"

# Releases up to v0.3.0 ran in Docker, on the same ports. Stopped for good, but
# nothing of it is deleted.
if command -v docker >/dev/null; then
  OLD="$(sudo docker ps -q --filter label=com.docker.compose.service=rally-server)" ||
    { OLD=""; echo "Docker doesn't answer. If Rally Gate ran in it, stop that by hand." >&2; }
  for id in $OLD; do
    dir="$(sudo docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$id")"
    ids="$(sudo docker ps -aq --filter "label=com.docker.compose.project.working_dir=$dir")"
    # shellcheck disable=SC2086 # one argument per container
    sudo docker update --restart=no $ids >/dev/null
    # shellcheck disable=SC2086
    sudo docker stop $ids >/dev/null
    echo "-- stopped the Docker version of Rally Gate ($dir); it no longer starts at boot --"
    echo "   Its containers and data are still there, but its event can't be opened here."
  done
fi

# The rally ports sit in Linux's ephemeral range (32768-60999), so any outgoing
# connection could hold one at the moment rally-server starts. Reserved, the
# kernel never hands them out; an explicit bind still works.
echo 'net.ipv4.ip_local_reserved_ports = 57430-57432,57439' | sudo tee /etc/sysctl.d/60-rally-gate.conf >/dev/null
sudo sysctl -q -p /etc/sysctl.d/60-rally-gate.conf

sudo tee "/etc/systemd/system/$SERVICE.service" >/dev/null <<EOF
[Unit]
Description=Rally Gate server
# rally-server.local is announced with the addresses the Pi has at the start.
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=0

[Service]
User=$SERVICE
ExecStart=$INSTALL_DIR/current/app/node $INSTALL_DIR/current/app/start.js
Environment=NO_SCREEN=1 OPEN_BROWSER=0
Environment=EVENTS_DIR=$DATA_DIR/events
Environment=RALLY_GATE_PROGRAM_DIR=$DATA_DIR/program
StateDirectory=$SERVICE
StateDirectoryMode=0750
WorkingDirectory=$DATA_DIR
Restart=always
RestartSec=3
# Only start.js gets the signal: it ends the server, and knows it was asked to.
KillMode=mixed
TimeoutStopSec=15
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
EOF

# From here and not from an update, which the service user could change.
sudo tee /usr/local/bin/rally-gate-reset-admin >/dev/null <<EOF
#!/bin/sh
# Forgets the organiser password and shows a new setup QR code (docs/auth.md).
cd /
exec sudo -u $SERVICE env EVENTS_DIR=$DATA_DIR/events \\
  $INSTALL_DIR/current/app/node $INSTALL_DIR/current/app/rally-server/dist/reset-admin.js
EOF
sudo chmod 0755 /usr/local/bin/rally-gate-reset-admin

sync
sudo sh -c 'ln -sfn "$1" "$2.new" && mv -T "$2.new" "$2"' sh "$CODE_DIR" "$INSTALL_DIR/current"
sudo systemctl daemon-reload
sudo systemctl enable --quiet "$SERVICE"
# `restart`: a running unit would silently keep serving the old version.
sudo systemctl restart "$SERVICE"

echo "-- waiting for the server --"
if ! curl -fsS --retry 60 --retry-delay 1 --retry-all-errors -o /dev/null http://127.0.0.1:57430/api/version 2>/dev/null; then
  sudo journalctl -u "$SERVICE" -n 30 --no-pager -o cat
  echo "The server doesn't answer. Its last messages are above." >&2
  exit 1
fi
sudo find "$INSTALL_DIR/versions" -mindepth 1 -maxdepth 1 ! -name "$VERSION" -exec rm -rf {} +

IP="$(hostname -I | awk '{print $1}')"
# The setup QR code, which the server prints until there is a password.
sudo journalctl --sync
INVOCATION="$(systemctl show -p InvocationID --value "$SERVICE")"
sudo journalctl -o cat --no-pager "_SYSTEMD_INVOCATION_ID=$INVOCATION" | sed -n '/^No organiser password yet/,/^Dashboard:/{/^Dashboard:/!p}'
echo
echo "Rally Gate is running and starts with the Pi: http://rally-server.local:57430 or http://$IP:57430"
echo "Forgotten organiser password: rally-gate-reset-admin"
echo "Messages of the server: journalctl -u $SERVICE -f"
