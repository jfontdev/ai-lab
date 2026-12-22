# AI Lab Ansible Playbook

Ansible setup for provisioning the AI Lab stack on Ubuntu Server 24.04.

## Requirements

- Ubuntu Server 24.04
- `sudo` access on target host
- Ansible installed on the machine where you run the command

## Install Ansible Dependencies

```bash
cd ansible
pip install ansible
ansible-galaxy collection install -r requirements.yml
```

## Choose One Execution Mode

### Option A: Remote mode (run from another machine)

1) Edit remote inventory:

```bash
cd ansible
nano inventory.ini
```

2) Run playbook:

```bash
ansible-playbook -i inventory.ini playbook.yml --ask-become-pass
```

### Option B: Local mode (run directly on target host)

Use this when the repo is already cloned on the target host.

```bash
cd ai-stack/ansible
ANSIBLE_CONFIG=ansible.local.cfg ansible-playbook playbook.yml -K
```

Local mode behavior:
- Uses `localhost` with `ansible_connection=local`
- Skips backend git checkout (`backend_manage_repo=false`)
- Uses existing repo checkout (`app_dir={{ playbook_dir | dirname }}`)

Lightweight debug (enabled by default):
- Task runtime summary (`profile_tasks`) at end of run
- Total playbook duration (`timer`) in recap
- Use `-vv` only when deep troubleshooting is needed

## Common Useful Commands

Run syntax checks:

```bash
cd ansible
ansible-playbook -i inventory.ini playbook.yml --syntax-check
ANSIBLE_CONFIG=ansible.local.cfg ansible-playbook playbook.yml --syntax-check
```

Run only specific roles:

```bash
ansible-playbook -i inventory.ini playbook.yml --tags base
ansible-playbook -i inventory.ini playbook.yml --tags ollama
ansible-playbook -i inventory.ini playbook.yml --tags docker
ansible-playbook -i inventory.ini playbook.yml --tags backend
```

Override variables:

```bash
ansible-playbook -i inventory.ini playbook.yml \
  -e @protected-vars.yml \
  -e "ollama_model=gemma4:e4b" \
  -e "app_repo_version=main" \
  -e "backend_manage_repo=true" \
  --ask-become-pass
```

## What Gets Installed

- Base packages + Node.js 26 LTS + Docker repo
- Ollama (`ollama` + `ollama-warmup` services)
- Docker containers: `qdrant`, `open-webui`
- Backend systemd service: `ai-backend`
- Helper scripts in user home: `health.sh`, `logs.sh`, `pull_models.sh`

## Endpoints

- Ollama: `http://localhost:11434`
- OpenWebUI: `http://localhost:8080`
- Qdrant: `http://localhost:6333`
- Backend: `http://localhost:3000`

## Post-Run Verification

Use `VERIFY.md` for the full checklist.

## Versioning

See `CHANGELOG.md`.

## Runtime and dependency versions

- Node.js follows `.nvmrc`. The base role verifies the official archive against SHA-256 values in `group_vars/all.yml` and installs under `/opt/ai-lab/node`. npm and systemd use the versioned executable. Update `.nvmrc` and the checksum map together. Existing system Node and NodeSource repositories remain available for other applications.
- Ollama defaults to 0.20.5. Fresh x86-64 installations verify official base and ROCm archives against GitHub release asset digests. Existing installations must match the configured version. Plan upgrades separately.
- Docker packages and image digests follow the observed Ubuntu 24.04 host. Override `docker_packages`, `qdrant_image` and `openwebui_image` for reviewed upgrades. The apt repository must provide the configured versions.
- Collections are fixed in `requirements.yml`. Update them deliberately and validate both inventory profiles.

Review storage, network and restart behavior in the remaining hardening steps before applying. Verify convergence in a disposable host before production.

## Service reconciliation and dependency installation

- Existing Qdrant uses a bind mount at `qdrant_storage_dir` and publishes HTTP port `qdrant_port` (6333). Existing OpenWebUI uses the named volume `openwebui_volume` (`open-webui`) and host networking with `openwebui_ollama_base_url` set to loopback. The roles inspect image identity, data mounts, networking and the relevant endpoint settings before starting stopped containers. A mismatch fails for review instead of recreating a container. Existing container environment and credentials are preserved. Fresh OpenWebUI requires a secret of at least 32 characters supplied through a protected variable file (for example via Ansible Vault). Existing containers are not rotated by this role.
- Ollama uses the `zz-ai-lab.conf` systemd drop-in. Defaults are one loaded model, one concurrent inference, context 4096, five-minute default residency and ROCm (`ollama_vulkan: false`). The backend can override residency per request. Flash attention and KV cache type remain optional overrides. The existing base service and other drop-ins are preserved; review precedence before applying. The `ollama_gpu_groups` list grants the service account access to render/video devices.
- `ollama_pull_models` defaults to false. When enabled, matching installed model tags are skipped, conflicting digests cause failure, missing models are pulled sequentially, and the final inventory is checked. Existing custom models are preserved.
- `ollama_warmup_enabled` controls boot enablement and disabling an active warmup. The helper does one bounded generation only if the configured model exists and the residency check is empty. It fails on HTTP, application and incomplete-generation errors. The API residency check is a snapshot, so schedule boot warmup before external clients submit requests.
- The backend runs `npm ci` when its Node version, package manifest or lockfile fingerprint changes, or the dependency stamp/Express package is missing. Code and rendered unit fingerprints trigger a restart only when needed. The healthy deployment stamp is written after `/health` confirms success. systemd reload handlers precede restart handlers.

The full playbook has not yet been converged against production. The isolated backend dependency tasks pass two successive executions (first `changed=2`, second `changed=0`); the final convergence and recovery exercise belongs to the deployment preparation.
