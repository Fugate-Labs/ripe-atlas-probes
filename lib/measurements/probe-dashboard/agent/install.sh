#!/bin/bash
# Install the probe dashboard agent (run by ripe-atlas/bootstrap.sh).
# Needs probedash.nft and probedash.py in /etc/probedash, and in the
# environment: PROBEDASH_BUCKET, PROBEDASH_BUCKET_REGION, PROBEDASH_REGION.
set -euo pipefail
SLUG="${1:?slug, e.g. use2}"
PROBE_ID="${2:-}"
: "${PROBEDASH_BUCKET:?}" "${PROBEDASH_BUCKET_REGION:?}" "${PROBEDASH_REGION:?}"
command -v nft >/dev/null || dnf -y -q install nftables
install -m 0755 /etc/probedash/probedash.py /usr/local/bin/probedash

cat > /etc/probedash/env <<EOF
PROBEDASH_SLUG=$SLUG
PROBEDASH_PROBE_ID=$PROBE_ID
PROBEDASH_BUCKET=$PROBEDASH_BUCKET
PROBEDASH_BUCKET_REGION=$PROBEDASH_BUCKET_REGION
PROBEDASH_REGION=$PROBEDASH_REGION
# IPv6 IMDS and dual-stack S3 work on every probe, IPv6-only or not.
AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE=IPv6
AWS_USE_DUALSTACK_ENDPOINT=true
EOF

cat > /etc/systemd/system/probedash-nft.service <<'EOF'
[Unit]
Description=Probe dashboard per-peer counters (nftables, accept-only)
After=network-pre.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/probedash/probedash.nft
ExecStop=/usr/sbin/nft delete table inet probedash
[Install]
WantedBy=multi-user.target
EOF

# Output also goes to a file the CloudWatch agent ships (one line per run).
cat > /etc/systemd/system/probedash.service <<'EOF'
[Unit]
Description=Probe dashboard push
After=network-online.target probedash-nft.service
Wants=network-online.target
[Service]
Type=oneshot
EnvironmentFile=/etc/probedash/env
ExecStart=/usr/local/bin/probedash
StandardOutput=append:/var/log/probedash.log
StandardError=append:/var/log/probedash.log
Nice=10
TimeoutStartSec=300
EOF

cat > /etc/systemd/system/probedash.timer <<'EOF'
[Unit]
Description=Probe dashboard push every 10 min
[Timer]
OnBootSec=60
OnUnitActiveSec=600
AccuracySec=15
[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now probedash-nft.service probedash.timer
systemctl start --no-block probedash.service
