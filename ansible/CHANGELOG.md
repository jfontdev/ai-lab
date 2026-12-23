# Changelog

All notable changes to the AI Lab Ansible project are documented in this file.

The format follows Keep a Changelog style and uses Semantic Versioning.

## [Unreleased]

## [0.4.0] - 2026-12-23

- TypeScript gateway, OpenAI-compatible chat and embeddings, model routing, optional llama.cpp manager, vision, tools, structured output, versioned indexing and conversational RAG.
- Correlated request telemetry, memory sampling, OpenWebUI gateway CA provisioning, same-CA certificate renewal, and later-release deployment and rollback.
- Verified isolated VM convergence, OpenWebUI integration and sequential ROCm/Vulkan gateway inference. Production deployment verified with a quiescent backup, zero-change second convergence and real GPU smoke. OpenWebUI trusts the gateway CA.

## [0.3.0] - 2026-12-22

### Added

- Isolated LXD rehearsal inventory, read-only deployment preflight, protected TLS/token bundle tools, verified quiescent backups and initial deployment rollback.
- Ollama runtime policy, inventory-aware model pulls and bounded boot warmup.
- Dedicated LAN firewall table and explicit, guarded Qdrant port migration with a verified backup and preserved original container.

### Changed

- Provision Node.js 26.15.1 from a versioned official archive with pinned SHA-256 and explicitly select it for npm and the backend service.
- Pin reference Docker packages, image digests, Ansible collections and Ollama release archives.
- Preserve existing container data mounts and settings through explicit configuration checks.
- Use dependency and deployment fingerprints for backend installation and service restart handlers, with HTTP health checks.
- Verify fresh and migrated convergence, including zero-change repeat runs, successful rollback in Ubuntu 24.04 VM, and ROCm inference on the deployed GEEKOM.

### Fixed

- Reuse the existing Docker apt source, archive the known generated duplicate before apt runs, and verify the signing key with a disposable GPG home.
- Resume an interrupted initial deployment using its existing verified backup without quiescing data services again.
- Reload systemd before service restarts and preserve Ollama's writable data home under service isolation.

### Security

- Require HTTPS and Bearer authentication for the LAN backend, with systemd credentials and a dynamic service user.
- Bind Ollama and Qdrant to IPv4 loopback; restrict the OpenWebUI and backend ports to the configured LAN.
- Verify OpenWebUI authentication, enforce SSH host-key verification, preserve existing home/alias settings and avoid caching Ansible facts on disk.

## [0.2.1] - 2026-04-18

### Fixed
- OpenWebUI container task compatibility by replacing unsupported `extra_hosts` with supported `etc_hosts` in `community.docker.docker_container`.

### Changed
- Refactored `README.md` to provide clearer, command-first guidance for remote and local execution modes.

## [0.2.0] - 2026-04-18

### Added
- Local execution profile with `ansible.local.cfg` and `inventory.local.yml`.
- Playbook preflight check for working sudo/become access.
- `backend_manage_repo` toggle to skip git checkout when repo is already cloned.

### Changed
- User defaults made more robust with `ansible_user | default(ansible_user_id)` fallback.
- Backend git repository tasks now run conditionally based on `backend_manage_repo`.
- Documentation expanded with remote/local execution instructions and validation steps.

## [0.1.0] - 2026-04-18

### Added
- Initial role-based Ansible setup for base, Ollama, Docker, backend, and SSH.
- User-agnostic defaults (`app_user`, `app_home`, `app_dir`) and dynamic SSH alias defaults.
- Backend deploy from public git repo (`https://github.com/jfontdev/ai-lab.git`) tracking `main`.
- Verification checklist in `VERIFY.md` and helper model script workflow.
