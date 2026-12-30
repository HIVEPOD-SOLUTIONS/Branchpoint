#!/usr/bin/env bash
# One Google Cloud VM for virtax and Branchpoint, as virtax's own GCP guide (docs.virtax.dev/setup/install/google-cloud)
# sets one up: an Intel N2 with nested virtualization, Ubuntu 26.04 (its GCP kernel 7.0 has what virtax needs), IP
# forwarding on, and the hosts' ports open. Run it in Cloud Shell, or wherever gcloud is signed in:
#
#   bash deploy/gcp.sh                 then: gcloud compute ssh branchpoint --zone europe-west1-b
#
# Settings: PROJECT (gcloud's current one), ZONE (europe-west1-b), MACHINE (n2-standard-8: 8 vCPU, 32 GB),
# DISK (200GB), NAME (branchpoint). The API port, 7400, stays closed: run bp on the VM, or through ssh -L.
set -euo pipefail
project=${PROJECT:-$(gcloud config get-value project 2>/dev/null)}
zone=${ZONE:-europe-west1-b}
machine=${MACHINE:-n2-standard-8}
disk=${DISK:-200GB}
name=${NAME:-branchpoint}
[ -n "$project" ] || { echo "no project: gcloud config set project <id>, or PROJECT=<id>" >&2; exit 1; }
echo "making $name ($machine, $disk) in $project, $zone"

gcloud services enable compute.googleapis.com --project "$project"
gcloud compute instances create "$name" \
  --project "$project" --zone "$zone" \
  --machine-type "$machine" \
  --enable-nested-virtualization \
  --can-ip-forward \
  --image-project ubuntu-os-cloud --image-family ubuntu-2604-lts-amd64 \
  --boot-disk-size "$disk" --boot-disk-type pd-balanced \
  --tags "$name"

# Hosts take 80 and 443 (every database is <name>.<domain>:443); public ports are 30000-32767. ssh is open on the
# default network already.
if ! gcloud compute firewall-rules describe "$name-ingress" --project "$project" >/dev/null 2>&1; then
  gcloud compute firewall-rules create "$name-ingress" --project "$project" \
    --allow tcp:80,tcp:443,tcp:30000-32767,udp:30000-32767 --target-tags "$name" \
    --description "virtax ingress for Branchpoint"
fi

ip=$(gcloud compute instances describe "$name" --project "$project" --zone "$zone" --format 'get(networkInterfaces[0].accessConfigs[0].natIP)')
echo
echo "made: $name at $ip"
echo "  ssh:     gcloud compute ssh $name --zone $zone"
echo "  domain:  ${ip//./-}.sslip.io resolves every name under it to $ip with no DNS to set up:"
echo "           bin/bp init --api <the VM's own address> --domain ${ip//./-}.sslip.io"
echo "  page:    gcloud compute ssh $name --zone $zone -- -L 9187:127.0.0.1:9187   then http://127.0.0.1:9187/"
echo "  stop it when you are done, to keep the credit: gcloud compute instances stop $name --zone $zone"
