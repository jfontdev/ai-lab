# AI Lab 4.4 — deployment and rollback

The approved policy is IPv4 LAN access to OpenWebUI and the HTTPS backend with a Bearer token. Ollama and Qdrant become local-only. This procedure is for the initial transition from the existing reference GEEKOM installation and requires an agreed maintenance window. Keep the existing backend checkout at `~/ai-stack` intact for rollback and keep Qdrant's existing data bind at `~/ai-stack/qdrant_storage`.

## Isolated rehearsal

Use a disposable Ubuntu 24.04 VM named `ai-lab-44-vm` with 2 vCPU and 3 GiB RAM. It must not mount production directories or GPU devices. `inventory.rehearsal.yml` refuses a non-VM target and disables model pulls, warmup and OpenWebUI online model downloads. Provide a separate disposable CA/token and private credentials for the fresh OpenWebUI admin. The local and remote profiles must also pass syntax checks.

```bash
cd ansible
ANSIBLE_BECOME_ASK_PASS=False ansible-playbook -i inventory.ini playbook.yml --syntax-check
ANSIBLE_CONFIG=ansible.local.cfg ANSIBLE_BECOME_ASK_PASS=False ansible-playbook playbook.yml --syntax-check
ANSIBLE_CONFIG=ansible.local.cfg ANSIBLE_BECOME_ASK_PASS=False \
  ansible-playbook -i inventory.rehearsal.yml playbook.yml --syntax-check
```

In the VM, install Ansible with the pinned collections, generate test credentials for the VM IP, install the runtime bundle and run the rehearsal inventory twice with the same private variables. Check actual nftables policy, systemd service sandbox, HTTPS, missing/wrong tokens, loopback listeners and persistent container mounts. Test the backup and rollback utilities on synthetic data. Never copy production credentials or data into the VM.

## Production preparation

1. Review the release commit and current clients. Reserve a stable LAN IPv4 or reissue the certificate when the address changes. Confirm trusted SSH fingerprints on the console and check that another LAN client can be used to verify the API/UI after deployment. Distribute the **public CA certificate** to authorized clients and transfer the private token through an appropriate protected channel. Keep the encrypted CA key and its passphrase separately protected, ideally offline. Never transfer either CA private material or the runtime private key to API clients.
2. Create the credential bundle outside Git, preferably in a private directory. The generator refuses to overwrite an existing bundle, uses a five-year encrypted local CA and a one-year server certificate with IP and DNS SANs. The four runtime files are installed root-only or root-owned by `install_credentials.py`; other files stay in the private bundle.

```bash
python3 ansible/maintenance/create_credentials.py --ip LAN_IPV4 --output /private/new-bundle
```

3. Prepare a clean detached release worktree from the reviewed commit. Preserve the running checkout and branch, so the existing systemd unit remains usable during rollback. Replace `REVIEWED_COMMIT` with the reviewed commit hash. Do not copy secret files into the worktree.

```bash
mkdir -p ~/ai-lab-experiments/releases
git worktree add --detach ~/ai-lab-experiments/releases/4.4 REVIEWED_COMMIT
```

4. Run the privileged read-only preflight to validate nftables with `nft -c` without applying rules, check certificates, capacity, mounts, service health and empty Ollama residency. It must pass. If the VM or the live preflight reveals unexpected configuration, correct the release or inventory before deploying.

```bash
cd ~/ai-lab-experiments/releases/4.4
sudo python3 ansible/maintenance/preflight.py --credentials /private/new-bundle
```

## Approved maintenance window

Pause inference and UI/vector writes. Ensure no model is resident. The following explicit command runs preflight again, exports the currently used container images and config privately, stops OpenWebUI then Qdrant for a consistent data archive, restores their original running state, verifies SHA-256, tar archives and SQLite restore, then installs runtime credentials and runs Ansible twice. The backup root is `/var/backups/ai-lab`, mode 0700. The backup contains container inspect metadata and original firewall/configuration, which can include secrets. Do not upload it or print its metadata.

```bash
./ansible/maintenance/deploy.sh --apply /private/new-bundle release-4.4
```

The first run sets the Qdrant migration flag with the verified backup directory. It stops and renames the original Qdrant container to `qdrant-pre-rebind` and starts a replacement with the same pinned image and data bind, published on `127.0.0.1:6333`. It verifies health, storage, image and listener, restoring the original name if the migration fails. The original container remains stopped with its full configuration and data mount available for rollback. Never start it concurrently with the replacement. The second run disables the migration flag and should skip the dependency install and service handlers. Some apt metadata/cache tasks can report changes due to expiry; investigate unexpected restarts, container IDs or data changes.

The API changes from the previous HTTP endpoint to HTTPS with a trusted CA and token. Ollama, Qdrant and backend can restart, and OpenWebUI/Qdrant are temporarily unavailable during the consistent archive. No model download is requested. After applying, follow [`VERIFY.md`](VERIFY.md): verify local and LAN health, TLS/authenticated chat, negative requests before inference, no outside-LAN access, and a single bounded E2B GPU request after approval. Keep the backup and original container until recovery tests and the owner have accepted the release. OpenWebUI still uses HTTP within the restricted LAN.

## Rollback

If convergence fails, first inspect the failed task and current health. Do not retry destructive operations or start the preserved Qdrant container while another instance uses the data mount. For the initial 4.4 migration, the following operation verifies the successful backup, original checkout and container identity before restoring the original container and service configuration. It removes only the newly installed AI Lab firewall table and managed unit/drop-ins, and keeps new credentials private. It preserves any failed replacement container under a different name instead of deleting it.

```bash
sudo python3 ansible/maintenance/rollback.py --label release-4.4 --confirm-rollback
```

This returns the initial live listeners and original backend unit, so the previous weaker network policy and HTTP endpoint are restored. Coordinate this change in the recovery window. The procedure intentionally refuses backups with a pre-existing AI Lab firewall table or a changed original backend checkout. It never restores the full nftables ruleset or overwrites persistent data. If a data-level recovery is necessary, verify `sha256sum -c SHA256SUMS` and extract the archive to a separate private recovery directory, inspect it and agree on a data recovery before changing the current volume or bind mount. The original images can be loaded from `images.tar` if necessary. Restore of a later release requires an updated rollback plan.

Maintenance regression checks (no production access):

```bash
python3 -m unittest discover -s ansible/maintenance -p 'test_*.py' -v
bash -n ansible/maintenance/deploy.sh
```
