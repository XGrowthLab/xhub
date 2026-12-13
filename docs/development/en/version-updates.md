# Version updates and rollback

A platform administrator can open **Administrator settings → Version updates** to check for releases. Standard installations let administrators choose the stable or beta channel on the same page. Check again after switching to see releases for that channel. After confirmation, a separate host service verifies and switches the gateway and console images. Reopen the page to resume monitoring.

**Current version** shows the running release when it has a verified rollback image pair. Images with a shared build revision show that commit, for example `main · e107582`. You can check the latest release in the channel and install a matching release pair on the host before using in-console updates.

## Stable and beta releases

Tag a reviewed commit that has passed checks. Stable tags use three components, such as v0.1.0. The first test release is v0.1.0-beta.1, with beta.2 and later tags available for follow-up testing.

A tag invokes the existing release gates and image builds. GitHub Releases attach docker-images.txt and xhub-release.json. The manifest binds the commit, both image digests, and a conservative database compatibility identifier. Beta tags do not advance latest. Publish a new version if a manifest needs to change.

## Enable the host service

The standard Linux installation enables the systemd service automatically. Source builds can check for releases. A matching published image pair and access to GHCR are required for the console to switch images and retain a verified rollback point. See the [installation guide](../../getting-started.md#install-on-linux-with-version-checks).

For an existing or customized deployment, connect the executor to the running project:

1. Install deploy/update_agent.py and deploy/update_manifest.py together in a host administrator controlled directory such as /opt/xhub-updater.
2. Adapt deploy/xhub-updater.service.example to your Compose path, project name and health URLs. The updater reads Releases from XGrowthLab/xhub. A protected EnvironmentFile may provide a read-only XHUB_RELEASE_TOKEN for a private repository. Registry credentials belong to host Docker.
3. Set XHUB_UPDATE_SOCKET=/run/xhub-updater/agent.sock in the gateway. Mount the directory /run/xhub-updater read-only at the same path and allow the gateway process to connect to the socket. The directory mount reconnects to the socket after a service restart.
4. Start the host service and recreate the gateway once. Stable is the default. Use `--allow-beta` to start a new instance on the beta channel. On an existing host, add `--enable-channel-switch` to ExecStart, reload systemd and restart the updater to let administrators save the channel from the console. Standard installations include this argument. Removing the argument fixes the channel to the host settings. Host administrators can supply --namespace and --manifest-file for an isolated or offline image mirror.

The default health URLs are http://127.0.0.1:4000/health/readiness and http://127.0.0.1:3000/login. Pass two --health-url arguments when the local ports or private IPv4 bindings differ. Only the host service controls Docker. This workflow supports a single gateway and console in the configured project.

## Switch and recover

The updater downloads and verifies both images before the switch. Gateway shutdown waits up to one minute for active HTTP requests and streams. A single gateway can still be briefly unavailable. Compose starts only the two application services with --no-deps. If startup or health checks fail, the updater attempts to restore the previous images. After a restart it checks any recorded switch against the actual image digests and service health. A healthy target can complete as planned, while an unhealthy or incomplete switch triggers recovery. If recovery still needs attention, the updater retains the transaction and blocks new operations until it can reconcile the deployment. The service journal records failures and operation IDs.

The standard installation uses /opt/xhub/docker-compose.yml. For a source deployment update, rebuild both images and recreate the application services with this file. The service manages compose.override.json in its state directory after the first in-console image switch. Include this file after the base Compose file in subsequent manual Compose operations. Retain the previous images while their rollback point is in use. Keep the state.json record restricted to deployment administrators.

### When to use Update now

| Check result | Admin action | Rollback |
| --- | --- | --- |
| Same compatibility ID or an approved equivalent | Confirm in the console | Keeps the last compatible image pair |
| Verified one-way expansion | Verify a restorable backup and confirm once | Tries to restore the original images on failure. No downgrade to old budget rules after success |
| Unknown transition, destructive change or missing paired release | Follow the host release procedure | Verify a recovery plan first |

Official beta.10 and beta.11 can move to the database contract introduced in beta.12. Later releases with the same target fingerprint also qualify. Install both updated Python files on the host once using the steps below. Replacing the application images alone leaves the host process unchanged. Older consoles lack the new expansion notice. Check your backup, free space and maintenance window. Pause administrative writes and leave new cycles disabled until the switch completes.

The new gateway runs its built-in idempotent migrations at startup for monthly forms, budget cycles, approvals and the nullable retry field. The agent never runs remote SQL or creates or restores backups. Table locks can delay startup. Failed switches restore application images only and retain added structures and existing records. Older gateways cannot enforce new cycle rules. Avoid manual downgrades after enabling cycles. If recovery fails, inspect the services, billing queue and database before restoring anything that might overwrite new charges.

### Reviewing compatibility for a release

Release CI fingerprints DDL, migrations, ORM definitions, startup code, storage formats and dependency locks. Put new migrations in a `migrations` directory or name them `*_migration.go`. Bump `DATABASE_FORMAT_VERSION` in `deploy/update_manifest.py` for incompatible format changes outside those inputs. Register a precise fingerprint in `database_fingerprint` for two-way compatibility only after testing legacy upgrades, restart, reads and writes by both versions, billing replay and rollback. This keeps existing agents usable. For one-way changes, register verified sources and target in `database_transition` and refresh the host updater. An `IF NOT EXISTS` clause cannot establish compatibility on its own. See [backup inventory and rotation](deployment-backup-rotation.md).

### Refresh the host updater

When the updater is idle, run these commands from a trusted source checkout containing the new updater. For a custom installation use the directory from the systemd unit’s `ExecStart`. This preserves images and data. Check for updates again after the restart. The legacy beta.3 and beta.4 mapping remains available.

```sh
updater_dir=/opt/xhub/updater
sudo install -m 0644 deploy/update_manifest.py deploy/update_agent.py "$updater_dir/" &&
  sudo systemctl restart xhub-updater.service
```

The updater refresh preserves the deployed images, Compose configuration, and database. Check for the release again in the console after the service restarts.
