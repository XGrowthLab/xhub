/** 版本检查、升级风险提示、一次确认与回退。动态参数由版本页面提供。 */
export const versionUpdatesEn = {
  versionUpdates: {
    "title": "Version updates",
    "description": "Manage gateway and console releases.",
    "loading": "Reading the current version…",
    "disabled": "The host update service is not enabled for this installation.",
    "current": "Current version",
    "channel": "Update channel",
    "beta": "Beta channel",
    "stable": "Stable channel",
    "switchToBeta": "Switch to beta channel",
    "switchToStable": "Switch to stable channel",
    "channelLocked": "The host configuration controls this instance’s release channel.",
    "previous": "Previous version",
    "unknown": "Unknown",
    "mainBuild": "main · {revision}",
    "commitBuild": "Build {revision}",
    "none": "None",
    "bootstrap": "This deployment needs a release to roll back to. Install the gateway and console images from the same release on the host before upgrading here.",
    "currentRelease": "There is no newer version in this channel.",
    "target": "Target version",
    "newRelease": "New release {version}",
    "available": "Update to {version} available",
    "latestRelease": "Latest channel release {version}",
    "prerelease": "Prerelease",
    "blockedTitle": "One-click update unavailable",
    "nextStep": "Back up the database and check again once the host updater supports this upgrade path.",
    "changes": "What’s changed",
    "changelog": "View full changelog",
    "pr": "View pull request #{number}",
    "notes": "View release notes",
    "expandTitle": "Automatic database upgrade",
    "expandDetails": "Startup adds missing tables and columns for monthly forms, budget cycles and approvals. Existing usage and billing records are preserved.",
    "expandLimit": "If health checks fail, the updater tries to restore the original images. After success, you cannot roll back to the previous budget rules here.",
    "confirmExpand": "Check that you have a restorable database backup. This update adds tables and columns and restarts the services. Expect a brief interruption. One-click rollback is unavailable after success.",
    "incompatible": "Automatic migration has not been verified for the database upgrade from {current} to {target}.",
    "check": "Check for updates",
    "apply": "Update now",
    "rollback": "Roll back",
    "confirmApply": "Update to {version}",
    "confirmRollback": "Roll back to {version}",
    "confirmDescription": "The gateway and console will restart. A single gateway may be briefly unavailable. Reopen this page to check progress.",
    "confirm": "Confirm",
    "cancel": "Cancel",
    "success": "Operation complete. Current version {version}.",
    "unavailable": "The update service is temporarily unavailable. Checking the status again.",
    "conflict": "Another operation is running or the selected version changed. Check the current status.",
    "stage": {
      "checking": "Checking for releases…",
      "pulling": "Preparing and verifying images…",
      "switching": "Switching services and checking health…",
      "recovering": "Restoring the previous version…"
    },
    "preparation": {
      "gateway": "gateway",
      "console": "console",
      "running": "Still running {version}",
      "unchanged": "No version change",
      "inspect": "Check the xhub-updater logs on the host to identify the failed step before retrying.",
      "registry_auth": {
        "title": "The registry denied access to the {service} image",
        "action": "Check the host updater’s Docker credentials and make sure the account can pull this image."
      },
      "registry_missing": {
        "title": "The registry could not find the requested {service} image",
        "action": "Check the image digest in the release manifest and confirm the image was pushed to the registry."
      },
      "registry_network": {
        "title": "The registry connection failed during the {service} image pull",
        "action": "Check network access, DNS, proxy settings and certificates on the host before retrying."
      },
      "pull_timeout": {
        "title": "The {service} image pull timed out",
        "action": "Check the connection and download speed between the host and the registry, then try again."
      },
      "disk_full": {
        "title": "Not enough storage to prepare the {service} image",
        "action": "Check free space and quotas on the Docker data volume. Keep the current and rollback images when freeing space."
      },
      "docker_unavailable": {
        "title": "Docker is unavailable for the {service} image",
        "action": "Make sure Docker is running on the host and the updater has permission to access it."
      },
      "image_mismatch": {
        "title": "The {service} image does not match the release manifest",
        "action": "Verify the image digest, version, commit and database compatibility identifier before retrying."
      },
      "local_missing": {
        "title": "The required {service} image is missing on the host",
        "action": "Restore the missing image from its release manifest and verify rollback is possible before retrying."
      }
    },
    "errors": {
      "interrupted": "The last operation was interrupted. The original version was kept or restored.",
      "rolled_back": "The new version failed its health checks. The original version was restored.",
      "recovery_required": "The original version could not be restored. Check the deployment on the host.",
      "check_failed": "Could not check for updates. Check the release source and the running images.",
      "prepare_failed": "Could not prepare and verify the required images",
      "invalid_target": "The version or current deployment changed. Check for updates again."
    }
  },
} as const;
