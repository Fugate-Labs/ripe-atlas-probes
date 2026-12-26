#!/bin/bash
# RIPE Atlas software probe on Amazon Linux 2023 minimal (EC2 user data, runs once per node).
#
# The probe's identity is its SSH key pair. It is kept in SSM Parameter Store,
# so a replacement Spot node comes back as the same probe:
#   <prefix>/probe-identity  SecureString (aws/ssm key): probe_key + probe_key.pub,
#                            tar.gz + base64, so both files restore byte for byte
#                            (the probe's SOS_ID hashes the .pub file, comment included)
#   <prefix>/probe-key-pub   String: the public key to register at atlas.ripe.net
# First boot ever: the package makes a key and this script stores it without
# --overwrite, so no later node can replace it. Every later boot restores it
# before the probe starts.
#
# AMI: AL2023 minimal (2 GiB root snapshot, 4 GiB volume). Minimal leaves out
# the AWS CLI, the SSM Agent and the CloudWatch agent; they are installed first.
#
# After the probe starts: the CloudWatch agent (config from SSM, written by CDK)
# and the probe dashboard agent (a CDK asset: per-peer nftables counters pushed
# to the dashboard bucket every 10 min). Neither one stops the probe if it fails.
#
# RIPE ships EL 8/9/10 packages, not AL2023. AL2023 has the same glibc (2.34) and
# OpenSSL 3 as EL9, so the EL9 repo installs here once its dependencies (semanage
# etc.) are present. The repo package is pinned by sha256.
#
# Any failure before the probe starts powers the node off after a pause. The
# launch template sets shutdown behaviour to terminate, so the Auto Scaling
# group starts a fresh node.
set -Eeuo pipefail # -E: the ERR trap also fires inside functions (restore_identity)

REGION='__REGION__'
SSM_PREFIX='__SSM_PREFIX__'
EL_RELEASE='__EL_RELEASE__'
REPO_PKG='__REPO_PKG__'
REPO_SHA256='__REPO_SHA256__'
IPV6_ONLY='__IPV6_ONLY__'
CW_AGENT_PARAM='__CW_AGENT_PARAM__'
AGENT_S3_URL='__AGENT_S3_URL__'
DASH_SLUG='__DASH_SLUG__'
DASH_PROBE_ID='__DASH_PROBE_ID__'
DASH_BUCKET='__DASH_BUCKET__'
DASH_BUCKET_REGION='__DASH_BUCKET_REGION__'
DNS_NAME='__DNS_NAME__'
DNS_ZONE_ID='__DNS_ZONE_ID__'
DNS_ROLE_ARN='__DNS_ROLE_ARN__'

ETC=/etc/ripe-atlas
RETRY_PAUSE=600 # seconds: a broken boot never loops faster than every ~10 min

export AWS_DEFAULT_REGION="$REGION"
# /dev/console too: get-console-output still shows a boot that never reached SSM.
exec > >(tee -a /var/log/ripe-atlas-bootstrap.log /dev/console | logger -t ripe-atlas-bootstrap) 2>&1

fail() {
  echo "bootstrap failed at line $1; powering off in ${RETRY_PAUSE}s so the ASG replaces this node"
  sleep "$RETRY_PAUSE"
  systemctl poweroff
}
trap 'fail $LINENO' ERR

# ---- swap: 0.5 GiB RAM on t3.nano is tight for dnf ----------------------------
if [ ! -f /swapfile ]; then
  dd if=/dev/zero of=/swapfile bs=1M count=512 status=none
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >>/etc/fstab
fi

# ---- base packages (not on the minimal AMI) ------------------------------------
# dnf reaches the AL2023 repos over IPv6 as well (s3.dualstack names).
dnf -y -q install awscli-2 amazon-ssm-agent amazon-cloudwatch-agent nftables tar gzip

# ---- IPv6-only: reach IMDS and AWS APIs over IPv6 -----------------------------
# The IPv4 IMDS (169.254.169.254) and the default *.amazonaws.com API names are
# IPv4-only.
if [ "$IPV6_ONLY" = yes ]; then
  export AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE=IPv6 AWS_USE_DUALSTACK_ENDPOINT=true
  # SSM Agent >= 3.3270 talks to the dual-stack ssm/ssmmessages endpoints.
  mkdir -p /etc/amazon/ssm
  cat >/etc/amazon/ssm/amazon-ssm-agent.json <<EOF
{ "Agent": { "Region": "$REGION", "UseDualStackEndpoint": true } }
EOF
fi
systemctl enable amazon-ssm-agent
systemctl restart amazon-ssm-agent

# ---- install ------------------------------------------------------------------
work=$(mktemp -d)
curl -fsSL --retry 5 -o "$work/$REPO_PKG" \
  "https://ftp.ripe.net/ripe/atlas/software-probe/${EL_RELEASE}/noarch/${REPO_PKG}"
echo "${REPO_SHA256}  $work/$REPO_PKG" | sha256sum -c --quiet
# The probe package's Requires, named explicitly (dnf here may not resolve file deps like /usr/sbin/semanage).
dnf -y -q install policycoreutils-python-utils psmisc libcap openssh-clients iproute procps-ng hostname
dnf -y -q install "$work/$REPO_PKG"
dnf -y -q install ripe-atlas-probe
rm -rf "$work"

# ---- identity -----------------------------------------------------------------
# A fresh install has made a new key; it is replaced below if one is stored.
restore_identity() {
  aws ssm get-parameter --name "$SSM_PREFIX/probe-identity" --with-decryption \
    --query Parameter.Value --output text | base64 -d | tar -C "$ETC" -xzf -
  echo "restored stored probe identity"
}

err=$(mktemp)
if aws ssm get-parameter --name "$SSM_PREFIX/probe-identity" --query Parameter.Name --output text >/dev/null 2>"$err"; then
  restore_identity
elif grep -q ParameterNotFound "$err"; then
  identity=$(tar -C "$ETC" -czf - probe_key probe_key.pub | base64 -w0)
  if aws ssm put-parameter --name "$SSM_PREFIX/probe-identity" --type SecureString --tier Standard \
    --value "$identity" --output text >/dev/null 2>"$err"; then
    echo "stored new probe identity; register $ETC/probe_key.pub at atlas.ripe.net"
  elif grep -q ParameterAlreadyExists "$err"; then
    restore_identity # another node stored one first: use it
  else
    cat "$err"
    false
  fi
  unset identity
else
  cat "$err" # e.g. AccessDenied: never mint a new identity on an unknown error
  false
fi
rm -f "$err"
chown ripe-atlas:ripe-atlas "$ETC/probe_key" "$ETC/probe_key.pub"
chmod 0600 "$ETC/probe_key"
chmod 0644 "$ETC/probe_key.pub"
# Convenience copy for registering the probe; the SecureString is the source of truth.
aws ssm put-parameter --name "$SSM_PREFIX/probe-key-pub" --type String --tier Standard --overwrite \
  --value "file://$ETC/probe_key.pub" --output text >/dev/null

# ---- self-heal: a probe that keeps crashing replaces its node ------------------
mkdir -p /etc/systemd/system/ripe-atlas.service.d
cat >/etc/systemd/system/ripe-atlas.service.d/heal.conf <<'EOF'
[Unit]
# 5 starts in 15 min (RestartSec=60) means it is not recovering on this node.
StartLimitIntervalSec=900
StartLimitBurst=5
OnFailure=ripe-atlas-replace-node.service

[Service]
RestartSec=60
EOF
cat >/etc/systemd/system/ripe-atlas-replace-node.service <<'EOF'
[Unit]
Description=Power off (terminate) this node so the Auto Scaling group replaces it

[Service]
Type=oneshot
ExecStart=/usr/bin/systemctl poweroff
EOF

# ---- probe settings (github.com/RIPE-NCC/ripe-atlas-software-probe#configuration-options)
# RXTXRPT: report interface traffic counters as measurement results. Without
# it, a bandwidth limit set on atlas.ripe.net keeps the probe out of UDMs.
cat >"$ETC/config.txt" <<'EOF'
RXTXRPT=yes
EOF
chmod 0644 "$ETC/config.txt"

# Package upgrades run from the stack's State Manager association (Sundays).

systemctl daemon-reload
systemctl enable --now ripe-atlas.service
echo "probe started"

# ---- extras: a failure here never stops the probe -------------------------------
trap - ERR
set +e

# CloudWatch agent (#115): memory and root-disk metrics, bootstrap and agent logs.
if [ "$IPV6_ONLY" = yes ]; then
  mkdir -p /etc/systemd/system/amazon-cloudwatch-agent.service.d
  cat >/etc/systemd/system/amazon-cloudwatch-agent.service.d/ipv6.conf <<'EOF'
[Service]
Environment=AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE=IPv6 AWS_USE_DUALSTACK_ENDPOINT=true
EOF
  systemctl daemon-reload
fi
if /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s \
  -c "ssm:$CW_AGENT_PARAM"; then
  echo "cloudwatch agent started"
else
  echo "WARNING: cloudwatch agent did not start"
fi

# Probe dashboard agent: code from the CDK asset, then its own installer.
install_dashboard() {
  local zip
  zip=$(mktemp --suffix=.zip)
  aws s3 cp "$AGENT_S3_URL" "$zip" --only-show-errors || return 1
  mkdir -p /etc/probedash
  python3 -m zipfile -e "$zip" /etc/probedash/ || return 1
  rm -f "$zip"
  PROBEDASH_BUCKET="$DASH_BUCKET" PROBEDASH_BUCKET_REGION="$DASH_BUCKET_REGION" PROBEDASH_REGION="$REGION" \
    bash /etc/probedash/install.sh "$DASH_SLUG" "$DASH_PROBE_ID"
}
if install_dashboard; then
  echo "dashboard agent installed"
else
  echo "WARNING: dashboard agent install failed"
fi
# The node's own name: AAAA (and A when it has a public IPv4), through the
# management account's subdomain-only DNS role. TTL 60: a replacement node
# takes the name over within a minute of booting.
update_dns() {
  local tok v6 v4 creds changes
  tok=$(curl -fsS -X PUT "http://[fd00:ec2::254]/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 60") || return 1
  v6=$(curl -fsS -H "X-aws-ec2-metadata-token: $tok" "http://[fd00:ec2::254]/latest/meta-data/ipv6") || return 1
  v4=$(curl -fsS -H "X-aws-ec2-metadata-token: $tok" "http://[fd00:ec2::254]/latest/meta-data/public-ipv4" 2>/dev/null || true)
  changes="{\"Action\":\"UPSERT\",\"ResourceRecordSet\":{\"Name\":\"$DNS_NAME\",\"Type\":\"AAAA\",\"TTL\":60,\"ResourceRecords\":[{\"Value\":\"$v6\"}]}}"
  if [[ "$v4" =~ ^[0-9.]+$ ]]; then
    changes="$changes,{\"Action\":\"UPSERT\",\"ResourceRecordSet\":{\"Name\":\"$DNS_NAME\",\"Type\":\"A\",\"TTL\":60,\"ResourceRecords\":[{\"Value\":\"$v4\"}]}}"
  fi
  creds=$(AWS_USE_DUALSTACK_ENDPOINT=true AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE=IPv6 aws sts assume-role \
    --role-arn "$DNS_ROLE_ARN" --role-session-name "probe-dns" \
    --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text) || return 1
  read -r AK SK ST <<<"$creds"
  AWS_ACCESS_KEY_ID="$AK" AWS_SECRET_ACCESS_KEY="$SK" AWS_SESSION_TOKEN="$ST" AWS_USE_DUALSTACK_ENDPOINT=true \
    aws route53 change-resource-record-sets --hosted-zone-id "$DNS_ZONE_ID" \
    --change-batch "{\"Changes\":[$changes]}" --output text >/dev/null
}
if update_dns; then
  echo "dns name updated: $DNS_NAME"
else
  echo "WARNING: dns name update failed"
fi
echo "bootstrap done"
