#!/usr/bin/env bash
# Removes the systemd user units. Keeps data/jobs.db (your statuses and notes).
set -euo pipefail
UNIT_DIR="$HOME/.config/systemd/user"
systemctl --user disable --now job-radar-scan.timer job-radar-web.service 2>/dev/null || true
rm -f "$UNIT_DIR/job-radar-web.service" "$UNIT_DIR/job-radar-scan.service" "$UNIT_DIR/job-radar-scan.timer"
systemctl --user daemon-reload
echo "✓ Job Radar units removed (data/jobs.db kept)."
