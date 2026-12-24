> Para actualizar el gateway desde 5.8 usa [GATEWAY-RELEASE.md](GATEWAY-RELEASE.md). Los procedimientos de 4.4 se conservan para recuperación histórica. Consulta la [guía actual](../README.md).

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

GitHub Actions usa Ansible 9.2.0 con core 2.16.14. El paquete Ansible incluye las versiones indicadas en `requirements.yml`, por lo que la CI ejecuta `ansible-galaxy collection install --offline -r ansible/requirements.yml` desde la raíz del repositorio.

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
  --ask-vault-pass \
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
- Backend: `https://<LAN_IP>:3000` (CA local confiable y token Bearer para `/chat`)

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

- Existing Qdrant uses a bind mount at `qdrant_storage_dir` and publishes HTTP port `qdrant_port` (6333). Existing OpenWebUI uses the named volume `openwebui_volume` (`open-webui-v0.14.3`) and host networking with `openwebui_ollama_base_url` set to loopback. The roles inspect image identity, data mounts, networking and the relevant endpoint settings before starting stopped containers. A mismatch fails for review instead of recreating a container. Existing container environment and credentials are preserved. Fresh OpenWebUI requires a secret of at least 32 characters supplied through a protected variable file (for example via Ansible Vault). Existing containers are not rotated by this role.
- Ollama uses the `zz-ai-lab.conf` systemd drop-in. Defaults are one loaded model, one concurrent inference, context 4096, five-minute default residency and ROCm (`ollama_vulkan: false`). The backend can override residency per request. Flash attention and KV cache type remain optional overrides. The existing base service and other drop-ins are preserved; review precedence before applying. The `ollama_gpu_groups` list grants the service account access to render/video devices.
- `ollama_pull_models` defaults to false. When enabled, matching installed model tags are skipped, conflicting digests cause failure, missing models are pulled sequentially, and the final inventory is checked. Existing custom models are preserved.
- `ollama_warmup_enabled` controls boot enablement and disabling an active warmup. The helper does one bounded generation only if the configured model exists and the residency check is empty. It fails on HTTP, application and incomplete-generation errors. The API residency check is a snapshot, so schedule boot warmup before external clients submit requests.
- The backend runs `npm ci` when its Node version, package manifest or lockfile fingerprint changes, or the dependency stamp/Express package is missing. Code and rendered unit fingerprints trigger a restart only when needed. The healthy deployment stamp is written after `/health` confirms success. systemd reload handlers precede restart handlers.

The full playbook has not yet been converged against production. The isolated backend dependency tasks pass two successive executions (first `changed=2`, second `changed=0`); the final convergence and recovery exercise belongs to the deployment preparation.

## Security policy (phase 4.3)

The owner selected LAN access to OpenWebUI and the backend API, with HTTPS and a bearer token for the API. Ollama and Qdrant listen on IPv4 loopback. `ai_lab_lan_interface` and `ai_lab_lan_cidr` default to the host's default IPv4 route. The network role installs a dedicated `inet ai_lab_lan` nftables table that drops access to the four AI Lab ports from other interfaces/subnets (IPv6 remote access is denied). Loopback and the selected LAN can access the intended listeners; existing firewall chains may still restrict traffic. SSH and unrelated ports retain their existing policy. The nft transaction flushes only its own table, and the systemd service loads it before Docker/backend at boot. Both units require the LAN policy to start successfully (the Docker drop-in only changes startup dependencies and does not request a Docker restart). An external firewall manager that flushes the entire ruleset must be reconciled in the deployment rehearsal. The role validates the file with `nft -c` before applying it.

Review the actual firewall and LAN interface under authorized access in 4.4. `ai_lab_manage_firewall=false` is for an explicitly reviewed external policy; it skips this role and does not remove previously installed rules. Never flush the entire nftables ruleset to roll back this project. During an agreed rollback restore previous backend/Docker unit definitions (including the Docker firewall dependency drop-in), reload systemd, disable the dedicated service and remove only `inet ai_lab_lan` if necessary.

### Backend credentials and certificates

Use an Ansible Vault encrypted `protected-vars.yml` for initial `backend_api_key` or rotation. Generate at least 32 characters of cryptographic randomness, e.g. `openssl rand -hex 32`, into a private file/editor rather than shell command arguments. Keep the token and CA private key out of Git. The role stores the token at `/etc/ai-lab/credentials/backend-api-key` with root-only permissions and reuses it when no new value is supplied. TLS defaults require `/etc/ai-lab/tls/backend.crt`, `/etc/ai-lab/tls/backend.key` and `/etc/ai-lab/tls/ca.crt` already provisioned. The private key must be root-owned 0400 or 0600; certificate and CA must be root-owned and non-writable by other users. Verify the certificate SAN matches `backend_bind_host` and distribute the public CA certificate to authorized clients. Certificate issuance and trust installation are part of 4.4. Reserve a stable LAN address or reissue the server certificate if the address changes. TLS and token are passed via systemd `LoadCredential`, and file changes trigger a restart via the deployment fingerprint. The backend runs as a dynamic, unprivileged user with a read-only view of its required code/dependencies, no Docker socket access, and no direct GPU devices. Ollama retains render/video access and writable model storage. Existing application home permissions are preserved.

### Container migration and authentication

Qdrant's existing wildcard publication is rejected by default. After checking a backup and approving the maintenance window, set `qdrant_rebind_existing=true` and provide `qdrant_backup_dir` for one reconciliation. The original stopped container is preserved under `qdrant-pre-rebind`, and the replacement uses the same writable data bind, image, environment and command while publishing `127.0.0.1:6333`. Verify final volume and listener, then return the flag to false. The saved container must not run concurrently with the replacement. See [DEPLOY.md](DEPLOY.md) for the verified backup and rollback procedure. Future Qdrant API-key policy can be added when RAG clients are introduced; local-only access is the current agreed boundary.

OpenWebUI remains on host networking with its existing named volume and current session key. Its public config must report authentication enabled and signup disabled. A fresh install requires a Vault-backed session key and initial admin credentials (`openwebui_secret_key`, `openwebui_admin_email`, `openwebui_admin_password`); the bootstrap password should be rotated and removed from the container environment in a reviewed follow-up. Existing environments are not overwritten. OpenWebUI currently uses HTTP on the restricted LAN; HTTPS for the UI would require a separately agreed proxy or TLS configuration. Do not expose it through router port forwarding.

### SSH and least privilege

Before a remote run, obtain the host public key fingerprint from a trusted console and add the verified key to the controller's known_hosts. Both profiles enable host key checking. The SSH role manages only its marked Host block, explicitly using the user's known_hosts and preserving other aliases. Fact caching is memory-only. Docker group membership is effectively root access, so new grants require `docker_grant_app_user_access=true`; existing operator membership is preserved. The backend service no longer shares that account.

The security role and service sandbox require a privileged deployment rehearsal. Systemd unit syntax, SSH rendering and HTTPS/authentication were validated in isolation; nft kernel validation and production migration remain pending 4.4.

For the initial 4.4 deployment, follow [DEPLOY.md](DEPLOY.md) and use the explicit maintenance scripts with a reviewed release checkout and agreed window.

## Actualización de OpenWebUI 6.1.1

El rol Docker fija el digest de 0.14.3 y rechaza sustituir un contenedor existente con otra imagen o volumen. La actualización desde 0.8.12 es una operación separada. Consultar [las migraciones de 0.9.0](https://github.com/open-webui/open-webui/releases/tag/v0.9.0), [las notas de 0.14.3](https://github.com/open-webui/open-webui/releases/tag/v0.14.3) y [la guía de actualización](https://docs.openwebui.com/getting-started/updating/).

El comando siguiente sirve **solo para el salto inicial desde 0.8.12** en el host de referencia con la conexión lab guardada y la imagen por digest descargada. Ejecutarlo en una ventana autorizada, sin sesiones activas, tras comprobar el espacio libre. Detiene OpenWebUI, clona los datos, compara archivos por SHA-256, comprueba SQLite y conserva la clave de firma y la CA. El gateway, Ollama y Qdrant permanecen activos.

```bash
python3 ansible/maintenance/upgradeOpenWebUI.py --ip 192.168.1.39 --confirm-window
```

El volumen activo contiene la clave de firma en `.webui_secret_key`. Proteger sus copias como credenciales. CORS permite el origen LAN y localhost o 127.0.0.1 en los puertos 8080 y 18080. Si cambia la IP, revisar el origen junto con el certificado. La CA se instala al arrancar. La comprobación de conexión admite tanto el documento JSON de 0.8.12 como la configuración por claves de 0.14.3.

En caso de fallo de verificación, el script conserva el intento fallido y reactiva la instancia anterior. Para una recuperación posterior, detener primero el acceso de usuarios y respaldar los cambios recientes. Conservar el contenedor nuevo detenido bajo otro nombre, renombrar `open-webui-pre-0143` a `open-webui` y arrancarlo con su volumen original `open-webui`. Comprobar versión, salud y acceso. Volver también a las referencias de imagen y volumen de 0.8.12 en Ansible antes de reconciliar. No arrancar la imagen antigua sobre la base migrada. Los mensajes posteriores al cambio permanecerán únicamente en el volumen nuevo.
