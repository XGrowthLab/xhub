"""验证标准发布安装的默认配置、首装选择和重复运行。"""

import json
import os
import shutil
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from deploy.install import configure, first_release, install_config, protected_directory
from deploy.test_update_agent import manifest


class InstallTests(unittest.TestCase):
    def test_stable_preferred_and_prerelease_bootstrap(self):
        """正式版优先。只有预发布时可以首装；发布为空时明确拒绝。用例不访问 GitHub。"""
        preview = {"manifest": manifest(2)}
        stable = {"manifest": {**manifest(3), "version": "v0.1.0"}}
        with patch("deploy.install.Releases") as releases:
            releases.return_value.latest.return_value = stable
            self.assertEqual(first_release(False), stable["manifest"])
            releases.assert_called_once_with(beta=False)
            releases.reset_mock()
            releases.return_value.latest.side_effect = [None, preview]
            self.assertEqual(first_release(False), preview["manifest"])
            self.assertEqual([call.kwargs["beta"] for call in releases.call_args_list], [False, True])
            releases.return_value.latest.side_effect = None
            releases.return_value.latest.return_value = None
            with self.assertRaisesRegex(ValueError, "installable manifest"):
                first_release(True)

    @unittest.skipUnless(shutil.which("docker"), "需要 Docker Compose 解析安装模板")
    def test_compose_pool_limits_survive_install(self):
        """验证真实单机模板展开与首装配置。覆盖未设置、空值、显式上限、禁用上限及非法值交给网关拒绝。
        不读取本地 .env，不连接数据库，不创建容器或持久文件。两种安装方式必须保留使用者的配置。
        """
        template = Path(__file__).resolve().parents[1] / "docker-compose.yml"
        opened, idle = "XHUB_DATABASE_MAX_OPEN_CONNS", "XHUB_DATABASE_MAX_IDLE_CONNS"
        for raw, expected, keep in [(None, "25", ""), ("", "25", ""), ("0", "0", "0"),
                                    ("12", "12", "5"), ("-1", "-1", "")]:
            with self.subTest(raw=raw):
                env = {k: v for k, v in os.environ.items() if not k.startswith(("COMPOSE_", "XHUB_"))}
                if raw is not None:
                    env[opened] = raw
                if keep:
                    env[idle] = keep
                result = subprocess.run(
                    ["docker", "compose", "--env-file", os.devnull, "-f", str(template), "config", "--format", "json"],
                    env=env, check=True, text=True, capture_output=True, timeout=15,
                )
                for images in (None, manifest(2)["images"]):
                    applied = install_config(json.loads(result.stdout), images, Path("/run/xhub-updater"))
                    settings = applied["services"]["gateway"]["environment"]
                    self.assertEqual(settings[opened], expected, "安装模板的每池打开连接上限错误")
                    self.assertEqual(settings[idle], keep, "首装覆盖了显式的空闲连接策略")

    def test_release_config(self):
        """渲染首装的发布摘要、主机回环端口和仅网关可用的只读 IPC 挂载，无容器副作用。"""
        config = {
            "name": "source",
            "services": {
                "gateway": {"build": {"context": "."}, "environment": {"EXISTING": "value"},
                            "ports": [{"target": 4000}], "volumes": []},
                "console": {"build": {"context": "."}},
                "redis": {"image": "redis:7-alpine"},
            },
        }
        images = manifest(2)["images"]
        services = install_config(config, images, Path("/run/xhub-updater"))["services"]
        gateway = services["gateway"]
        self.assertNotIn("name", config)
        self.assertEqual(gateway["image"], images["gateway"])
        self.assertEqual(services["console"]["image"], images["console"])
        self.assertEqual(gateway["environment"], {"EXISTING": "value", "XHUB_UPDATE_SOCKET": "/run/xhub-updater/agent.sock"})
        self.assertEqual(gateway["volumes"], [{"type": "bind", "source": "/run/xhub-updater", "target": "/run/xhub-updater",
                                              "read_only": True, "bind": {"create_host_path": False}}])
        self.assertEqual(gateway["ports"][0]["host_ip"], "127.0.0.1")
        self.assertNotIn("volumes", services["console"])
        for service in ("gateway", "console"):
            self.assertNotIn("build", services[service])

    def test_configure_resumes_without_overwriting_deployment(self):
        """在临时目录首装、重试和恢复缺失配置，保留运维自定义与回退状态，结束清理文件。"""
        with TemporaryDirectory() as local, patch("deploy.install.Compose") as compose, \
             patch("deploy.install.first_release", return_value=manifest(2)) as release:
            root = Path(local)
            target, state, runtime = (root / name for name in ("target", "state", "runtime"))
            for folder in (target, state, runtime):
                protected_directory(folder, 0o700)
            docker = compose.return_value
            docker.run.return_value = ""
            docker.compose.return_value = json.dumps({"services": {"gateway": {"environment": {}, "volumes": []}, "console": {}}})
            path = configure(root, target, state, runtime, False, use_release=True)
            original = path.read_bytes()
            path.write_text("# local customization")
            rollback = state / "compose.override.json"
            rollback.write_text("preserve")
            self.assertEqual(configure(root, target, state, runtime, False, use_release=True).read_text(), "# local customization")
            self.assertEqual(rollback.read_text(), "preserve")
            path.unlink()
            self.assertEqual(configure(root, target, state, runtime, False, use_release=True).read_bytes(), original)
            with self.assertRaisesRegex(ValueError, "original install directory and options"):
                configure(root, target, state, runtime, True, use_release=True)
            release.assert_called_once_with(False)

    def test_source_install_uses_local_images_without_github(self):
        """默认安装检查本地网关与控制台镜像，挂载更新 socket，不读发布源，结束删除临时配置。"""
        with TemporaryDirectory() as local, patch("deploy.install.Compose") as compose, \
             patch("deploy.install.first_release") as release:
            root = Path(local)
            docker = compose.return_value
            docker.run.return_value = ""
            docker.compose.return_value = json.dumps({"services": {
                "gateway": {"image": "xhub-gateway", "environment": {}, "volumes": []},
                "console": {"image": "xhub-console"},
            }})
            file = configure(root, root, root, root, False)
            services = json.loads(file.read_text())["services"]
            self.assertEqual(services["gateway"]["image"], "xhub-gateway")
            self.assertNotIn("platform", services["gateway"])
            self.assertEqual([call.args[0] for call in docker.image.call_args_list], ["xhub-gateway", "xhub-console"])
            release.assert_not_called()
            docker.prepare.assert_not_called()

    def test_existing_compose_and_unsafe_directory_are_refused(self):
        """已有自建部署和非受控目录被拒绝，运维配置保持原样，临时目录自动清理。"""
        with TemporaryDirectory() as local:
            target = Path(local)
            existing = target / "docker-compose.yml"
            existing.write_text("# managed by operator")
            with self.assertRaisesRegex(ValueError, "existing deployment"):
                configure(target, target, target, target, False)
            self.assertEqual(existing.read_text(), "# managed by operator")
            link = target / "link"
            link.symlink_to(target, target_is_directory=True)
            with self.assertRaisesRegex(ValueError, "Unsafe deployment directory"):
                protected_directory(link, 0o700)
