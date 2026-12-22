#!/usr/bin/env bash
# Initial 4.4 deployment. Run from a reviewed detached release checkout as jordi.
set -euo pipefail

if [[ $# != 3 || ( $1 != --apply && $1 != --resume ) ]]; then
  echo "Usage: $0 --apply|--resume PRIVATE_CREDENTIAL_DIRECTORY BACKUP_LABEL" >&2
  exit 2
fi

operation=$1
credential_dir=$(realpath "$2")
backup_label=$3
if [[ ! "$backup_label" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$ ]]; then
  echo 'Invalid backup label' >&2
  exit 2
fi
release_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
if [[ $(id -un) != jordi || "$release_dir" == /home/jordi/ai-stack ]]; then
  echo 'Run as jordi from the isolated release checkout; preserve the old checkout.' >&2
  exit 2
fi
if git -C "$release_dir" symbolic-ref --quiet HEAD >/dev/null || [[ -n $(git -C "$release_dir" status --porcelain) ]]; then
  echo 'The release must be a clean, detached, reviewed Git commit.' >&2
  exit 2
fi

printf 'Release commit: %s\n' "$(git -C "$release_dir" rev-parse HEAD)"
sudo -v
# No backup quiescence or configuration changes until all privileged checks pass.
sudo python3 "$release_dir/ansible/maintenance/preflight.py" --credentials "$credential_dir"
if [[ "$operation" == --apply ]]; then
  sudo python3 "$release_dir/ansible/maintenance/backup.py" --label "$backup_label" --confirm-quiesce
else
  # Reuse the completed backup only when preflight confirms the original state.
  sudo sh -c 'cd "$1" && sha256sum -c SHA256SUMS' sh "/var/backups/ai-lab/$backup_label"
fi
sudo python3 "$release_dir/ansible/maintenance/install_credentials.py" --source "$credential_dir"

# Keep persistent Qdrant data at the original production checkout path.
cd "$release_dir/ansible"
common_args=(
  -i inventory.local.yml playbook.yml
  -e ansible_user=jordi -e app_user=jordi -e app_home=/home/jordi
  -e backend_manage_repo=false -e run_ssh=false
  -e qdrant_storage_dir=/home/jordi/ai-stack/qdrant_storage
  -e ollama_pull_models=false
)
if ! sudo env ANSIBLE_CONFIG=ansible.local.cfg ANSIBLE_BECOME_ASK_PASS=False \
  ansible-playbook "${common_args[@]}" \
  -e qdrant_rebind_existing=true -e "qdrant_backup_dir=/var/backups/ai-lab/$backup_label"; then
  echo "Deployment failed. Review the error and the rollback procedure for backup $backup_label." >&2
  exit 1
fi
sudo env ANSIBLE_CONFIG=ansible.local.cfg ANSIBLE_BECOME_ASK_PASS=False \
  ansible-playbook "${common_args[@]}" -e qdrant_rebind_existing=false
printf 'Deployment and second convergence completed. Backup: /var/backups/ai-lab/%s\n' "$backup_label"
