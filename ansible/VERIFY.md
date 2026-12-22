# AI Lab Post-Apply Verification

Use this after running the playbook on the target host.

## 1) Playbook syntax and inventory (control machine)

```bash
cd ansible
ansible-playbook -i inventory.ini playbook.yml --syntax-check
ansible-inventory -i inventory.ini --graph
```

Local profile validation:

```bash
cd ansible
ANSIBLE_CONFIG=ansible.local.cfg ansible-playbook playbook.yml --syntax-check
ansible-inventory -i inventory.local.yml --graph
```

## Runtime version (target host)

```bash
/opt/ai-lab/node/node-v26.15.1-linux-x64/bin/node --version
systemctl show ai-backend -p ExecStart
ollama --version
```

Expect Node v26.15.1 (use the corresponding arm64 path on ARM64), that versioned executable in the backend unit, and Ollama 0.20.5. Compare Docker image digests with `roles/docker/defaults/main.yml`.

## 2) Core services status (target host)

```bash
systemctl is-enabled docker ollama ai-backend
systemctl is-enabled ollama-warmup  # Expect enabled or disabled according to configuration
systemctl is-active docker ollama ai-backend
systemctl status ollama --no-pager
systemctl status ai-backend --no-pager
```

Expected:
- `is-enabled` returns `enabled`.
- `is-active` returns `active`.

## 3) Containers (target host)

```bash
docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
```

Expected running containers:
- `open-webui`
- `qdrant`

## 4) Endpoint checks (target host)

```bash
curl -fsS http://localhost:11434/api/tags
curl -fsS http://localhost:3000/health
curl -fsS http://localhost:6333/readyz
curl -fsS http://localhost:8080/health
```

Expected:
- Ollama tags endpoint responds with JSON.
- Backend health responds with `{"status":"ok"}`.
- Qdrant readiness endpoint responds with HTTP 200.
- OpenWebUI health returns HTTP 200.

## 5) Repository checkout checks (target host)

```bash
git -C ~/ai-stack remote -v
git -C ~/ai-stack rev-parse --abbrev-ref HEAD
git -C ~/ai-stack log -1 --oneline
```

Expected:
- Remote URL points to `https://github.com/jfontdev/ai-lab.git`.
- Active branch is `main` (unless you overrode `app_repo_version`).
- Latest commit is visible.

If using local mode (`backend_manage_repo=false`), this section validates the repo you already cloned.

## 6) Installed helper scripts (target host)

```bash
ls -l ~/health.sh ~/logs.sh ~/pull_models.sh
bash ~/health.sh
```

Expected:
- Scripts exist and are executable.
- Health script reports active services.

In local mode, scripts are copied from the existing repo checkout in `app_dir`.

## 7) Backend model wiring (target host)

```bash
grep '^Environment=OLLAMA_MODEL=' /etc/systemd/system/ai-backend.service
systemctl show ai-backend -p Environment
```

Expected:
- `OLLAMA_MODEL=gemma4:e4b` (or your overridden value).

## 8) Optional model pulls (target host)

```bash
nano ~/pull_models.sh
bash ~/pull_models.sh

# Or manual
ollama pull gemma4:e2b
ollama pull gemma4:e4b
ollama pull gemma4:26b
```

Verify models:

```bash
ollama list
```

## 9) Chat streaming smoke test (target host)

```bash
curl -N -X POST http://localhost:3000/chat \
  -H "Content-Type: application/json" \
  -d '{"prompt":"Say hello in one short sentence."}'
```

Expected:
- Server-sent stream output appears.
- Ends with `[DONE]`.

## 10) If something fails

```bash
journalctl -u ollama -n 100 --no-pager
journalctl -u ai-backend -n 100 --no-pager
docker logs --tail 100 open-webui
docker logs --tail 100 qdrant
```

## 6) Repeat convergence in a disposable host

Repeat the same playbook and inventory without changing input variables. Check that the backend dependency tasks skip, no restart handlers run, the container IDs and persistence mounts match, and all four HTTP health checks pass. Record the recap and investigate any `changed` tasks before deployment. Review `systemctl show ollama -p DropInPaths` for the managed drop-in and any competing overrides. Do not dump the full container environment or systemd environment into logs.
