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
curl -fsS --cacert "$AI_LAB_BACKEND_CA" "$AI_LAB_BACKEND_URL/health"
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
curl -N --cacert "$AI_LAB_BACKEND_CA" \
  --header "@$AI_LAB_BACKEND_AUTH_HEADER" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"Say hello in one short sentence."}' \
  "$AI_LAB_BACKEND_URL/chat"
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

## 11) Repeat convergence in a disposable host

Repeat the same playbook and inventory without changing input variables. Check that the backend dependency tasks skip, no restart handlers run, the container IDs and persistence mounts match, and all four HTTP health checks pass. Record the recap and investigate any `changed` tasks before deployment. Review `systemctl show ollama -p DropInPaths` for the managed drop-in and any competing overrides. Do not dump the full container environment or systemd environment into logs.

## 12) Security verification after authorized deployment

Set `AI_LAB_BACKEND_URL` to the LAN HTTPS URL, `AI_LAB_BACKEND_CA` to the public CA file and `AI_LAB_BACKEND_AUTH_HEADER` to a mode-0600 file containing the Bearer authorization header. Never disable certificate validation. Verify the trusted certificate, `401` on `/chat` before inference for missing or incorrect tokens, and successful SSE with the correct token. Check both an authorized IPv4 LAN client and an out-of-scope client if available. From LAN, UI and backend must be reachable and ports 11434/6333 must be refused or filtered. From loopback Ollama and Qdrant must remain reachable.

```bash
ss -lnt
sudo nft list table inet ai_lab_lan
systemctl show ai-backend -p User -p DynamicUser -p NoNewPrivileges -p ProtectSystem -p PrivateDevices
curl -fsS http://127.0.0.1:8080/health
curl -sS -o /dev/null -w '%{http_code}\n' --cacert "$AI_LAB_BACKEND_CA" \
  -H 'Content-Type: application/json' -d '{}' "$AI_LAB_BACKEND_URL/chat"
```

Expect the backend service dynamic user and protection options, HTTP 401 for the unauthorized request, and the dedicated firewall table. The authenticated request with `{}` must return 400 before inference. Verify effective OpenWebUI auth and disabled signup in its public `/api/config` features without dumping all configuration. Verify storage identity, Qdrant loopback publication, Ollama loopback listener and GPU inference once approved. Check SSH connectivity through a separately opened session before concluding the deployed firewall is healthy.
