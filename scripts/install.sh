#!/usr/bin/env bash
# Installs two systemd *user* units (no sudo):
#   job-radar-web.service   → dashboard at http://localhost:4321, starts on login
#   job-radar-scan.timer    → runs the scan every morning (default 08:00 IST); catches up on next boot if the laptop was off
# Usage: scripts/install.sh [HH:MM]        e.g. scripts/install.sh 07:30
set -euo pipefail

TIME="${1:-08:00}"
[[ "$TIME" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]] || { echo "Time must be HH:MM (24h), got '$TIME'"; exit 1; }

DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node)"
PORT="${PORT:-4321}"
UNIT_DIR="$HOME/.config/systemd/user"
mkdir -p "$UNIT_DIR" "$DIR/data"

cat > "$UNIT_DIR/job-radar-web.service" <<EOF
[Unit]
Description=Job Radar dashboard (http://localhost:$PORT)

[Service]
WorkingDirectory=$DIR
Environment=PORT=$PORT
ExecStart=$NODE --no-warnings $DIR/src/server.ts
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF

cat > "$UNIT_DIR/job-radar-scan.service" <<EOF
[Unit]
Description=Job Radar morning scan
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=$DIR
Environment=PORT=$PORT
ExecStart=$NODE --no-warnings $DIR/src/run.ts --scheduled --notify
StandardOutput=append:$DIR/data/scan.log
StandardError=append:$DIR/data/scan.log
TimeoutStartSec=30min
EOF

cat > "$UNIT_DIR/job-radar-scan.timer" <<EOF
[Unit]
Description=Run Job Radar scan every morning at $TIME IST

[Timer]
OnCalendar=*-*-* $TIME:00 Asia/Kolkata
Persistent=true
RandomizedDelaySec=120

[Install]
WantedBy=timers.target
EOF

# stop a manually started dashboard from this folder so the service can take the port
for pid in $(pgrep -f "^[^ ]*node .*src/server.ts" || true); do
  [ "$(readlink "/proc/$pid/cwd" 2>/dev/null)" = "$DIR" ] && kill "$pid" && echo "stopped manual dashboard (pid $pid)"
done

systemctl --user daemon-reload
systemctl --user enable --now job-radar-web.service job-radar-scan.timer
systemctl --user restart job-radar-web.service

echo
echo "✓ Dashboard:  http://localhost:$PORT"
echo "✓ Scan timer: daily at $TIME IST"
systemctl --user list-timers job-radar-scan.timer --no-pager | head -3
echo
echo "Run a scan now:     systemctl --user start job-radar-scan.service"
echo "Scan log:           tail -f $DIR/data/scan.log"
echo "Uninstall:          $DIR/scripts/uninstall.sh"
