# Changelog

All notable changes to the AI Lab Ansible project are documented in this file.

The format follows Keep a Changelog style and uses Semantic Versioning.

## [Unreleased]

- Add isolated LXD rehearsal inventory, read-only deployment preflight, protected TLS/token bundle tools, verified quiescent backups and initial deployment rollback.
- Preserve the original Qdrant container during port migration and require its verified backup before creating a replacement.
- Verify full fresh and migrated convergence, including zero-change repeat runs and successful rollback in Ubuntu 24.04 VM.

- Require HTTPS and Bearer authentication for the LAN backend, with systemd credentials and a dynamic service user.
- Prepare a dedicated LAN firewall table, loopback-only Ollama/Qdrant and a guarded Qdrant port migration.
- Check OpenWebUI authentication, enforce SSH host-key verification and preserve existing home/alias settings.

- Preserve existing container data mounts and settings through explicit configuration checks.
- Add Ollama runtime policy, inventory-aware model pulls and bounded boot warmup.
- Use dependency and deployment fingerprints for backend installation and service restart handlers, with HTTP health checks.

- Provision Node.js 26 from a versioned official archive with pinned SHA-256 and explicitly select it for npm and the backend service.
- Pin reference Docker packages, image digests, Ansible collections and Ollama release archives.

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
