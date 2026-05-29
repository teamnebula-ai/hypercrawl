#!/usr/bin/env bash
#
# bootstrap.sh — provision the GCP resources for HyperCrawl on a single GCE VM.
#
# This script is IDEMPOTENT and SAFE to re-run: every step checks whether the
# resource already exists before creating it, and tolerates "already exists"
# results. It does NOT run automatically — an operator runs it once, with Shawn,
# after reading deploy/gcp/README.md.
#
# It does NOT create secrets or store any credentials. Secrets (ANTHROPIC_API_KEY,
# session/<domain>, Firebase service-account JSON) are seeded separately via
# `gcloud secrets` and the local `hypercrawl auth push` flow — see the README.
#
# Parameterize via env vars (all have sensible defaults):
#   PROJECT_ID   GCP+Firebase project id        (default: hypercrawl-neb)
#   REGION       compute region                 (default: us-central1)
#   ZONE         compute zone                    (default: us-central1-a)
#   VM_NAME      GCE instance name               (default: hypercrawl-vm)
#   MACHINE      GCE machine type                (default: e2-medium)
#   BILLING_ACCOUNT_ID  optional — if set, the script links billing for you.
#
# Example:
#   PROJECT_ID=hypercrawl-neb REGION=us-central1 bash deploy/gcp/bootstrap.sh
#
set -euo pipefail

# ----------------------------------------------------------------------------
# Parameters (override via env)
# ----------------------------------------------------------------------------
PROJECT_ID="${PROJECT_ID:-hypercrawl-neb}"
REGION="${REGION:-us-central1}"
ZONE="${ZONE:-us-central1-a}"
VM_NAME="${VM_NAME:-hypercrawl-vm}"
MACHINE="${MACHINE:-e2-medium}"

# Derived resource names — kept in one place so they are easy to audit.
SA_NAME="hypercrawl-vm"
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
STATIC_IP_NAME="hypercrawl-ip"
FW_HTTPS_NAME="hypercrawl-allow-https"
FW_HTTP_NAME="hypercrawl-allow-http"
NETWORK="default"

# The startup script lives next to this file. We pass it to the VM via
# --metadata-from-file so the VM configures itself on first boot.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STARTUP_SCRIPT="${SCRIPT_DIR}/vm-startup.sh"

echo "==> HyperCrawl GCP bootstrap"
echo "    PROJECT_ID=${PROJECT_ID}  REGION=${REGION}  ZONE=${ZONE}"
echo "    VM_NAME=${VM_NAME}  MACHINE=${MACHINE}"
echo

# ----------------------------------------------------------------------------
# 0) Preflight — gcloud must be installed and authenticated.
# ----------------------------------------------------------------------------
if ! command -v gcloud >/dev/null 2>&1; then
  echo "ERROR: gcloud CLI not found. Install the Google Cloud SDK and run 'gcloud auth login'." >&2
  exit 1
fi

if [ ! -f "${STARTUP_SCRIPT}" ]; then
  echo "ERROR: startup script not found at ${STARTUP_SCRIPT}" >&2
  exit 1
fi

# ----------------------------------------------------------------------------
# 1) Project — create if missing.
# ----------------------------------------------------------------------------
echo "==> [1/7] Project: ${PROJECT_ID}"
if gcloud projects describe "${PROJECT_ID}" >/dev/null 2>&1; then
  echo "    project already exists — skipping create"
else
  echo "    creating project..."
  gcloud projects create "${PROJECT_ID}" --name="HyperCrawl NEB"
fi

# Pin gcloud to this project for the rest of the run (does not mutate the
# operator's global default; we pass --project explicitly everywhere too).
gcloud config set project "${PROJECT_ID}" >/dev/null

# ----------------------------------------------------------------------------
# 2) Billing — must be linked before any API/VM can be created.
#    We do NOT hardcode a billing account. If BILLING_ACCOUNT_ID is provided we
#    link it; otherwise we verify billing is enabled and pause with instructions.
# ----------------------------------------------------------------------------
echo "==> [2/7] Billing"
if [ -n "${BILLING_ACCOUNT_ID:-}" ]; then
  echo "    linking billing account ${BILLING_ACCOUNT_ID}..."
  gcloud billing projects link "${PROJECT_ID}" \
    --billing-account="${BILLING_ACCOUNT_ID}" || true
fi

# Verify billing is actually enabled (link may need the beta component; the
# describe below is the source of truth either way).
BILLING_ENABLED="$(gcloud billing projects describe "${PROJECT_ID}" \
  --format='value(billingEnabled)' 2>/dev/null || echo "false")"

if [ "${BILLING_ENABLED}" != "True" ] && [ "${BILLING_ENABLED}" != "true" ]; then
  cat >&2 <<EOF

  ERROR: Billing is NOT linked to project ${PROJECT_ID}.
  GCP cannot enable APIs or create a VM without billing.

  Link it interactively in the console:
    https://console.cloud.google.com/billing/linkedaccount?project=${PROJECT_ID}

  Or re-run this script with your billing account id:
    gcloud billing accounts list        # find the ACCOUNT_ID (XXXXXX-XXXXXX-XXXXXX)
    BILLING_ACCOUNT_ID=<id> bash deploy/gcp/bootstrap.sh

  Stopping here so nothing half-provisions.
EOF
  exit 1
fi
echo "    billing enabled — continuing"

# ----------------------------------------------------------------------------
# 3) Enable required APIs.
#    compute            — the GCE VM
#    secretmanager      — sessions + ANTHROPIC_API_KEY + Firebase SA creds
#    identitytoolkit    — Firebase Auth (ID-token verification at the gate)
# ----------------------------------------------------------------------------
echo "==> [3/7] Enabling APIs (idempotent)"
gcloud services enable \
  compute.googleapis.com \
  secretmanager.googleapis.com \
  identitytoolkit.googleapis.com \
  --project="${PROJECT_ID}"
echo "    APIs enabled"

# ----------------------------------------------------------------------------
# 4) Service account + IAM. The VM runs as this SA and only needs to READ
#    secrets (roles/secretmanager.secretAccessor). Least privilege.
# ----------------------------------------------------------------------------
echo "==> [4/7] Service account: ${SA_EMAIL}"
if gcloud iam service-accounts describe "${SA_EMAIL}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  echo "    service account already exists — skipping create"
else
  echo "    creating service account..."
  gcloud iam service-accounts create "${SA_NAME}" \
    --project="${PROJECT_ID}" \
    --display-name="HyperCrawl VM"
fi

# Grant secret-accessor. add-iam-policy-binding is idempotent (no-op if already bound).
echo "    binding roles/secretmanager.secretAccessor..."
gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/secretmanager.secretAccessor" \
  --condition=None >/dev/null

# ----------------------------------------------------------------------------
# 5) Reserve a static external IP. DNS will point at this; it must survive VM
#    recreation, so it is reserved independently of the instance.
# ----------------------------------------------------------------------------
echo "==> [5/7] Static external IP: ${STATIC_IP_NAME}"
if gcloud compute addresses describe "${STATIC_IP_NAME}" \
     --region="${REGION}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  echo "    static IP already reserved — skipping"
else
  echo "    reserving static IP..."
  gcloud compute addresses create "${STATIC_IP_NAME}" \
    --region="${REGION}" --project="${PROJECT_ID}"
fi
STATIC_IP="$(gcloud compute addresses describe "${STATIC_IP_NAME}" \
  --region="${REGION}" --project="${PROJECT_ID}" --format='value(address)')"
echo "    static IP = ${STATIC_IP}"

# ----------------------------------------------------------------------------
# 6) Firewall rules. Caddy terminates TLS on :443; :80 is needed for the ACME
#    HTTP-01 challenge (Let's Encrypt). Both open to the internet — the MCP
#    endpoint itself is gated by Firebase Auth at the application layer.
# ----------------------------------------------------------------------------
echo "==> [6/7] Firewall rules"
if gcloud compute firewall-rules describe "${FW_HTTPS_NAME}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  echo "    ${FW_HTTPS_NAME} already exists — skipping"
else
  echo "    creating ${FW_HTTPS_NAME} (tcp:443)..."
  gcloud compute firewall-rules create "${FW_HTTPS_NAME}" \
    --project="${PROJECT_ID}" \
    --network="${NETWORK}" \
    --direction=INGRESS \
    --action=ALLOW \
    --rules=tcp:443 \
    --source-ranges=0.0.0.0/0 \
    --target-tags=hypercrawl
fi

if gcloud compute firewall-rules describe "${FW_HTTP_NAME}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  echo "    ${FW_HTTP_NAME} already exists — skipping"
else
  echo "    creating ${FW_HTTP_NAME} (tcp:80 for ACME)..."
  gcloud compute firewall-rules create "${FW_HTTP_NAME}" \
    --project="${PROJECT_ID}" \
    --network="${NETWORK}" \
    --direction=INGRESS \
    --action=ALLOW \
    --rules=tcp:80 \
    --source-ranges=0.0.0.0/0 \
    --target-tags=hypercrawl
fi

# ----------------------------------------------------------------------------
# 7) Create the GCE VM. Debian 12, static IP, the SA above, cloud-platform scope
#    (IAM roles do the real gating), the hypercrawl network tag (matches the
#    firewall target-tags), and the startup script that configures the box.
# ----------------------------------------------------------------------------
echo "==> [7/7] GCE VM: ${VM_NAME}"
if gcloud compute instances describe "${VM_NAME}" \
     --zone="${ZONE}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  echo "    VM already exists — skipping create"
  echo "    (to apply a changed startup script, recreate the VM or re-run vm-startup.sh by hand)"
else
  echo "    creating VM..."
  gcloud compute instances create "${VM_NAME}" \
    --project="${PROJECT_ID}" \
    --zone="${ZONE}" \
    --machine-type="${MACHINE}" \
    --image-family=debian-12 \
    --image-project=debian-cloud \
    --boot-disk-size=30GB \
    --boot-disk-type=pd-balanced \
    --address="${STATIC_IP}" \
    --service-account="${SA_EMAIL}" \
    --scopes=cloud-platform \
    --tags=hypercrawl \
    --metadata=HYPERCRAWL_GCP_PROJECT="${PROJECT_ID}" \
    --metadata-from-file=startup-script="${STARTUP_SCRIPT}"
fi

# ----------------------------------------------------------------------------
# Next steps — printed for the operator. Nothing here mutates state.
# ----------------------------------------------------------------------------
cat <<EOF

==> Bootstrap complete.

Static external IP: ${STATIC_IP}

Next steps (manual / interactive):

  1. DNS — create an A record pointing your domain at the static IP:
         <your-domain>   A   ${STATIC_IP}
     Caddy needs this resolving before it can obtain a TLS cert.

  2. Firebase Auth — enable it in the console for this project:
         https://console.firebase.google.com/project/${PROJECT_ID}/authentication
     Add the project to Firebase (Build > Authentication > Get started),
     then grab the Web API key from Project settings. See deploy/gcp/README.md.

  3. Secrets — seed the secrets the VM reads (never commit these):
         printf '%s' "\$ANTHROPIC_API_KEY" | gcloud secrets create ANTHROPIC_API_KEY \\
             --project=${PROJECT_ID} --data-file=- 2>/dev/null \\
           || printf '%s' "\$ANTHROPIC_API_KEY" | gcloud secrets versions add ANTHROPIC_API_KEY \\
             --project=${PROJECT_ID} --data-file=-
     Sessions are seeded from the Mac:
         hypercrawl auth save <domain>
         HYPERCRAWL_GCP_PROJECT=${PROJECT_ID} hypercrawl auth push <domain>

  4. Set HYPERCRAWL_DOMAIN on the VM (Caddy reads it) — see vm-startup.sh / README.

  5. Point openclaw at  https://<your-domain>/mcp  with a Firebase ID token
     in the Authorization: Bearer header. See deploy/gcp/README.md.

EOF
