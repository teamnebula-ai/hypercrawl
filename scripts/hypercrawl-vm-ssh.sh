#!/usr/bin/env bash
# SSH into hypercrawl-vm (hypercrawl-neb / us-central1-a).
#
# Preferred path for Cursor cloud agents: direct SSH as ubuntu with the
# google_compute_engine key already in project metadata (ubuntu@cursor).
# IAP (`gcloud compute ssh --tunnel-through-iap`) needs
# roles/iap.tunnelResourceAccessor on the caller — grant that separately.
set -euo pipefail

PROJECT="${HYPERCRAWL_GCP_PROJECT:-hypercrawl-neb}"
ZONE="${HYPERCRAWL_VM_ZONE:-us-central1-a}"
VM="${HYPERCRAWL_VM_NAME:-hypercrawl-vm}"
USER_NAME="${HYPERCRAWL_VM_USER:-ubuntu}"
KEY="${HYPERCRAWL_VM_SSH_KEY:-$HOME/.ssh/google_compute_engine}"

if [[ ! -f "$KEY" ]]; then
  echo "missing SSH key: $KEY (gcloud compute ssh usually creates ~/.ssh/google_compute_engine)" >&2
  exit 2
fi

IP="${HYPERCRAWL_VM_IP:-}"
if [[ -z "$IP" ]]; then
  if [[ -n "${GOOGLE_APPLICATION_CREDENTIALS:-}" ]] || command -v gcloud >/dev/null 2>&1; then
    IP="$(gcloud compute instances describe "$VM" --project="$PROJECT" --zone="$ZONE" \
      --format='value(networkInterfaces[0].accessConfigs[0].natIP)')"
  fi
fi
if [[ -z "$IP" ]]; then
  echo "set HYPERCRAWL_VM_IP or ensure gcloud can describe $VM" >&2
  exit 2
fi

exec ssh -i "$KEY" \
  -o StrictHostKeyChecking=accept-new \
  -o ServerAliveInterval=30 \
  -o ConnectTimeout=15 \
  "$USER_NAME@$IP" "$@"
