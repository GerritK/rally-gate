#!/bin/bash
# Everything outside /opt/rally-gate that belongs to one version of the gate
# software: units, sudoers, rally-gate-net and the beep command. Part of the gate
# package and run as root by install-gate-pi.sh, and again whenever `current`
# points to another version, so it must work offline, without questions and any
# number of times. Restarting the services is the caller's job.
#
# Needs more from the system than this (an apt package, a group, a Node major)?
# That goes into install-gate-pi.sh, with deploy/gate-system-level raised.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
CURRENT=/opt/rally-gate/current
SERVICE_USER=rally-gate

# put <mode> <path>: the file from stdin, complete or not at all. A power cut in
# an update must leave the units whole that finish it at the next start.
put() {
  cat >"$2.new"
  chmod "$1" "$2.new"
  sync "$2.new"
  mv "$2.new" "$2"
}

put 0644 /etc/systemd/system/rally-gate-agent.service <<EOF
[Unit]
Description=rally-gate gate-agent
After=network.target

[Service]
Type=simple
WorkingDirectory=$CURRENT
ExecStart=/usr/bin/node apps/gate/dist/agent/main.js
EnvironmentFile=/etc/rally-gate/gate.env
Restart=always
# Without a delay, five failed starts in 10s make systemd give up for good — a
# gate whose sensor or SDR was unplugged at boot would never come back.
RestartSec=5
# EXIT_CONFIG_INVALID (apps/gate/src/agent/exit-codes.ts): a setting in gate.env
# breaks its rule. Restarting can't fix that, so the unit stays failed until
# gate-config saves and starts it again; it also marks the field.
RestartPreventExitStatus=3
User=$SERVICE_USER
# Lets the openstint adapter run its decoder SCHED_FIFO (chrt) without root.
LimitRTPRIO=70
# /run/rally-gate-agent: the decoder's latest status, read by gate-config.
# Removed when the agent stops, so a stopped decoder reads as no status at all.
RuntimeDirectory=rally-gate-agent

[Install]
WantedBy=multi-user.target
EOF

# A separate unit from gate-agent on purpose: gate-agent restarts forever, so a
# bad setting turns into a crash loop — and a config UI hosted inside it would
# die with the thing it exists to repair, leaving SSH as the only way in. See
# docs/gate-config-ui.md.
put 0644 /etc/systemd/system/rally-gate-config.service <<EOF
[Unit]
Description=rally-gate gate config UI
After=network.target

[Service]
Type=simple
WorkingDirectory=$CURRENT/apps/gate
ExecStart=/usr/bin/node dist/gate-config/main.js
Restart=always
RestartSec=5
User=$SERVICE_USER
# Port 80 only redirects to 57439 — it is what phones probe to detect a captive
# portal. The capability lets a non-root service bind it, and nothing else.
Environment=CAPTIVE_PORT=80
AmbientCapabilities=CAP_NET_BIND_SERVICE
# chrony's sourcedir, created owned by User= since gate-config writes the time
# source there. Preserved so a gate-config restart doesn't drop the source.
RuntimeDirectory=chrony-rally
RuntimeDirectoryPreserve=yes

[Install]
WantedBy=multi-user.target
EOF

# Networking goes through a wrapper rather than a sudoers rule for nmcli, whose
# arguments vary and so would need a wildcard. That grant is effectively a root
# shell for whoever gets into the service — `nmcli connection import type openvpn`
# runs that file's up-script as root — where this one fixes every argument but
# the SSID and password. See the header of deploy/rally-gate-net.
put 0755 /usr/local/sbin/rally-gate-net <"$HERE/rally-gate-net"

# Status sounds from outside the agent: the hotspot watchdog (root) and the
# settings page's power-off, which runs as $SERVICE_USER already. No root needed.
put 0755 /usr/local/bin/rally-gate-beep <<EOF
#!/bin/sh
if [ "\$(id -u)" = 0 ]; then
  exec runuser -u $SERVICE_USER -- /usr/bin/node $CURRENT/apps/gate/dist/agent/beep-cli.js "\$@"
fi
exec /usr/bin/node $CURRENT/apps/gate/dist/agent/beep-cli.js "\$@"
EOF

# Exact commands rather than a blanket rule: on the hotspot and right after
# power-on a session needs no pass, so what the services can do as root is the
# boundary.
# Checked before it is put in place: a malformed sudoers file locks out sudo entirely.
SUDOERS="$(mktemp)"
trap 'rm -f "$SUDOERS"' EXIT
cat >"$SUDOERS" <<EOF
$SERVICE_USER ALL=(root) NOPASSWD: /usr/bin/systemctl restart rally-gate-agent
$SERVICE_USER ALL=(root) NOPASSWD: /usr/bin/systemctl poweroff
$SERVICE_USER ALL=(root) NOPASSWD: /usr/bin/chronyc reload sources
$SERVICE_USER ALL=(root) NOPASSWD: /usr/bin/chronyc refresh
$SERVICE_USER ALL=(root) NOPASSWD: /usr/local/sbin/rally-gate-net
$SERVICE_USER ALL=(root) NOPASSWD: /usr/bin/systemctl start rally-gate-update
EOF
visudo -cf "$SUDOERS" >/dev/null
put 0440 /etc/sudoers.d/rally-gate-config <"$SUDOERS"

# Installs an update gate-config has stored (docs/updates.md "On a Pi"). It runs
# this very script while it does, hence `put`: the running copy stays intact.
put 0755 /usr/local/sbin/rally-gate-update <"$HERE/rally-gate-update"

# exec: started counts as running, so gate-config gets its answer out before it
# is restarted, and reads as busy until the update is through.
put 0644 /etc/systemd/system/rally-gate-update.service <<'EOF'
[Unit]
Description=rally-gate update

[Service]
Type=exec
ExecStart=/usr/local/sbin/rally-gate-update
EOF

put 0644 /etc/systemd/system/rally-gate-update-check.service <<'EOF'
[Unit]
Description=rally-gate update cut off by a restart
Before=rally-gate-config.service

[Service]
Type=exec
ExecStart=/usr/local/sbin/rally-gate-update check

[Install]
WantedBy=multi-user.target
EOF

# Reachability before the gate has a network — the state the config page is
# most needed in. Also the recovery path *after* a network that used to work
# stops working (wrong password, moved out of range, a different router at the
# next event), which is the difference between a gate a marshal can rescue and
# one that needs a keyboard.
put 0644 /etc/systemd/system/rally-gate-hotspot.service <<'EOF'
[Unit]
Description=rally-gate hotspot fallback
After=NetworkManager.service
Wants=NetworkManager.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/rally-gate-net watchdog
EOF

put 0644 /etc/systemd/system/rally-gate-hotspot.timer <<'EOF'
[Unit]
Description=rally-gate hotspot fallback check

[Timer]
# How long a network may take to associate, or be gone, is counted in these
# runs: RAISE_AFTER_CHECKS in rally-gate-net.
OnBootSec=30s
OnUnitActiveSec=30s
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable rally-gate-agent rally-gate-config rally-gate-update-check
# Without NetworkManager the watchdog would just fail every 30s.
if command -v nmcli >/dev/null; then
  systemctl enable --now rally-gate-hotspot.timer
fi
