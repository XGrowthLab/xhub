"""为 Playwright 创建独立真实 Compose 工程、本地镜像仓库和主机执行器。"""

from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from deploy.publish_release import Publisher
from deploy.update_manifest import (
    MONTHLY_CONTRACT, MONTHLY_SOURCE,
    BENEFIT_SOURCE, BASE_DATABASE_COMPATIBILITY, CYCLE_SOURCES, CYCLES_CONTRACT, LEGACY_DATABASE_COMPATIBILITY, database_fingerprint,
)

REGISTRY = os.environ.get("E2E_UPDATE_REGISTRY", "ghcr.io/distribution/distribution:3.0.0")
NGINX = "nginx:1.28-alpine"
BETA_THREE_REVISION = "02c4466c018cbe2fb5295ba18d55917f264de8e1"
DENIED_DIGEST = "sha256:" + "0" * 64


def run(*args, timeout=180):
    """执行测试 Docker 操作，失败保留脱敏标准错误供本地排查。"""
    result = subprocess.run(args, text=True, capture_output=True, timeout=timeout, cwd=ROOT)
    if result.returncode:
        raise RuntimeError(f"{' '.join(args[:3])}: {result.stderr[-1800:]}")
    return result.stdout.strip()


def image(name):
    """预取公开基础镜像，已有本机依赖可复用，无需 GitHub Release 凭据。"""
    if subprocess.run(["docker", "image", "inspect", name], capture_output=True).returncode:
        run("docker", "pull", name)


def wait_for(operation, timeout=40):
    """等待确定性本地依赖，失败报告最后一次操作原因。"""
    until = time.monotonic() + timeout
    last = None
    while time.monotonic() < until:
        try:
            if value := operation():
                return value
        except (OSError, RuntimeError) as error:
            last = error
        time.sleep(.2)
    raise RuntimeError(f"fixture did not start: {last}")


def container_port(name, port):
    """读取当前测试容器的回环发布端口，拒绝默认路由到其他容器。"""
    value = run("docker", "port", name, f"{port}/tcp")
    if not re.fullmatch(r"127\.0\.0\.1:\d+", value):
        raise RuntimeError("fixture port is not bound to loopback")
    return value


def endpoint(url):
    """访问实际 Compose 服务，返回页面版本字符串供断言。"""
    with urlopen(url, timeout=2) as response:
        return response.read(1024).decode().strip()


def make_release(directory, registry, variant, resources, update_compatibility):
    """供浏览器夹具在 directory 生成 variant 的发布清单，返回 registry 中可核对的两个镜像摘要和版本字段。
    普通升级使用 update_compatibility，跨结构升级使用已审核的清单标识。摘要解析失败即终止，resources 回收镜像。
    """
    release = f"v0.1.0-beta.{variant}"
    revision = str(variant) * 40
    compatibility = "b" * 64 if variant == 7 else update_compatibility
    if variant == 3:
        revision, compatibility = BETA_THREE_REVISION, BASE_DATABASE_COMPATIBILITY
    elif variant == 4:
        (release, revision, compatibility), = LEGACY_DATABASE_COMPATIBILITY
    elif variant == 11:
        release, revision, compatibility = sorted(CYCLE_SOURCES)[-1]
    elif variant == 12:
        revision, compatibility = "a0637fb9993b2c4190e87f9092b74baa668e7bb4", CYCLES_CONTRACT
    elif variant == 14:
        release, revision, compatibility = BENEFIT_SOURCE
    elif variant == 15:
        # 既是上一条升级路径的目标，也是月度台账的起点。不能把当前工作树的结构误作历史指纹。
        release, revision, compatibility = MONTHLY_SOURCE
    elif variant == 17:
        revision, compatibility = "f" * 40, MONTHLY_CONTRACT
        if database_fingerprint(ROOT) != compatibility:
            raise ValueError("unreviewed monthly migration")
    images = {}
    for service in ("gateway", "console"):
        config = directory / "nginx.conf"
        status = 503 if variant == 6 and service == "gateway" else 200
        config.write_text(f'server {{ listen 80; location / {{ return {status} "{release}"; }} }}\n')
        tag = f"{registry}/xhub-{service}:{release[1:]}"
        with ExitStack() as stack:
            container = run("docker", "create", NGINX)
            stack.callback(run, "docker", "rm", "-v", container)
            run("docker", "cp", str(config), f"{container}:/etc/nginx/conf.d/default.conf")
            run("docker", "commit", "--change", f"LABEL org.opencontainers.image.version={release}",
                "--change", f"LABEL org.opencontainers.image.revision={revision}",
                "--change", f"LABEL io.xhub.database-compatibility={compatibility}", container, tag)
        resources.callback(run, "docker", "image", "rm", tag)
        result = run("docker", "push", tag)
        match = re.search(r"\bdigest: (sha256:[0-9a-f]{64})", result)
        if not match:
            raise RuntimeError("test release push returned no digest")
        reference = f"{registry}/xhub-{service}@{match[1]}"
        run("docker", "pull", reference)
        images[service] = reference
    return {"schema": 1, "version": release, "revision": revision, "database_compatibility": compatibility, "images": images}


def write_json(path, value):
    """把合成发布清单写入固定测试目录，浏览器在明确定义的步骤切换夹具。"""
    path.write_text(json.dumps(value) + "\n")


def stop(process):
    """关闭此次启动的执行器，必要时强制停止，确保套接字和文件句柄均已释放。"""
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)


def start_registry(directory, name, resources, deny_console):
    """为本次测试启动回环 Registry 并返回主机地址。按需对一个测试摘要拒绝访问，容器由 resources 逆序回收。"""
    # distribution 将 5001 留作诊断端口，拒绝测试另选容器内端口，对外仍只绑定回环随机端口。
    port = 8501 if deny_console else 5000
    run("docker", "run", "-d", "--name", name, "-p", f"127.0.0.1::{port}",
        "-e", "REGISTRY_HTTP_RELATIVEURLS=true", REGISTRY)
    resources.callback(run, "docker", "rm", "-fv", name)
    if deny_console:
        # Docker 真正请求受限的清单，其他请求仍由同一隔离仓库处理；不截获浏览器或执行器的响应。
        config = directory / "registry.conf"
        config.write_text(f"""server {{
            listen {port};
            client_max_body_size 0;
            location = /v2/xhub-console/manifests/{DENIED_DIGEST} {{
                default_type application/json;
                return 403 '{{"errors":[{{"code":"DENIED","message":"denied"}}]}}';
            }}
            location / {{
                proxy_pass http://127.0.0.1:5000;
                proxy_http_version 1.1;
                proxy_set_header Host $http_host;
                proxy_request_buffering off;
            }}
        }}
""")
        proxy = run("docker", "create", "--network", "container:" + name, NGINX)
        resources.callback(run, "docker", "rm", "-fv", proxy)
        run("docker", "cp", str(config), f"{proxy}:/etc/nginx/conf.d/default.conf")
        run("docker", "start", proxy)
    address = container_port(name, port)
    wait_for(lambda: endpoint("http://" + address + "/v2/") == "{}")
    return "localhost:" + address.rsplit(":", 1)[1]


def main():
    """由回归命令读取环境选择历史版本或月度升级，运行双语浏览器及真实 Compose 切换。
    默认执行 Playwright，可从命令行替换测试命令。返回退出码，失败时输出执行器日志并回收临时资源。
    """
    for dependency in (REGISTRY, NGINX, "postgres:16", "redis:7-alpine"):
        image(dependency)
    with TemporaryDirectory(prefix="xhub-upd-", dir="/tmp") as local, ExitStack() as resources:
        directory = Path(local)
        agent_path = ROOT / "deploy/update_agent.py"
        base_variant, update_compatibility = 4, BASE_DATABASE_COMPATIBILITY
        if os.environ.get("E2E_VERSION_LEGACY_BETA3") == "1":
            # 对照已安装的旧执行器验证发布标识，读取本地 Git 对象，测试结束随临时目录清理。
            base_variant, update_compatibility = 3, database_fingerprint(ROOT)
            for script in ("update_agent.py", "update_manifest.py"):
                (directory / script).write_text(run("git", "show", f"{BETA_THREE_REVISION}:deploy/{script}") + "\n")
            agent_path = directory / "update_agent.py"
        expansion = os.environ.get("E2E_VERSION_EXPANSION") == "1"
        if expansion and os.environ.get("E2E_VERSION_MONTHLY") == "1":
            base_variant = 15
        elif expansion:
            base_variant = 14 if os.environ.get("E2E_VERSION_BENEFITS") == "1" else 11
        target_variant = {11: 12, 14: 15, 15: 17}.get(base_variant, 5)
        project = "xhub-upd-" + secrets.token_hex(4)
        registry_name = project + "-registry"
        check_denial = base_variant == 4
        registry = start_registry(directory, registry_name, resources, check_denial)
        print("Preparing versioned Compose images in a private test registry", flush=True)
        base, update, broken, incompatible = [
            make_release(directory, registry, v, resources, update_compatibility) for v in (base_variant, target_variant, 6, 7)
        ]
        # 在隔离 Registry 实测重跑发布重新发现同一摘要，GitHub 读写另由命令边界测试覆盖。
        publisher = Publisher("example/xhub", base["version"])
        publisher.namespace = registry + "/xhub"
        for references in (base["images"], None):
            assert publisher.recover_images(references, base["revision"], base["database_compatibility"]) == base["images"]
        print("Verified digest recovery from pinned references and existing version tags", flush=True)
        feed = directory / "release.json"
        write_json(feed, update)
        if check_denial:
            denied = {**update["images"], "console": f"{registry}/xhub-console@{DENIED_DIGEST}"}
            write_json(directory / "denied.json", {**update, "images": denied})
        for target, name in ((update, "update"), (broken, "broken"), (incompatible, "incompatible"), ({"schema": 2}, "invalid")):
            write_json(directory / (name + ".json"), target)
        compose = directory / "compose.json"
        write_json(compose, {"services": {
            **{service: {"image": reference, "ports": ["127.0.0.1::80"]} for service, reference in base["images"].items()},
            "postgres": {"image": "postgres:16", "environment": {"POSTGRES_PASSWORD": "fixture-only"}},
            "redis": {"image": "redis:7-alpine"},
        }})
        compose_args = ("docker", "compose", "-p", project, "-f", str(compose))
        resources.callback(run, *compose_args, "down", "-v")
        # 明确分配固定回环端口，否则容器重建后随机端口会改变，旧健康检查地址不再有效。
        write_json(compose, {"services": publish_fixed_ports(json.loads(compose.read_text())["services"])})
        run(*compose_args, "up", "-d")
        ids = {service: run(*compose_args, "ps", "-q", service) for service in ("gateway", "console", "postgres", "redis")}
        # 初始化临时进程只监听 Unix socket；等待实际监听 TCP 的数据库，避免初始化完成前误判就绪。
        postgres = ("docker", "exec", "-e", "PGPASSWORD=fixture-only", ids["postgres"],
                    "psql", "-h", "127.0.0.1", "-qXAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres")
        redis = ("docker", "exec", ids["redis"], "redis-cli", "--raw")
        wait_for(lambda: run(*postgres, "-c", "SELECT 1;"))
        run(*postgres, "-c", "CREATE TABLE rollout_marker (label text); INSERT INTO rollout_marker VALUES ('original');")
        run(*redis, "SET", "rollout-marker", "original")
        gateway_url = "http://" + container_port(ids["gateway"], 80) + "/health/readiness"
        console_url = "http://" + container_port(ids["console"], 80) + "/login"
        wait_for(lambda: endpoint(gateway_url) == base["version"] and endpoint(console_url) == base["version"])

        if base_variant in (14, 15):
            # 正式清单已预装后停掉隔离仓库，证明两份镜像无需再次鉴权或下载即可完成扩展升级。
            run("docker", "stop", registry_name)
            print("Testing verified preloaded digests with the fixture registry offline", flush=True)
        ipc = directory / "ipc" / "updater.sock"
        state = directory / "state"
        if check_denial:
            # 离线清单不含 GitHub 正文。按执行器真实缓存格式预置上次检查结果，首屏验证说明与迁移拦截。
            # 仅写入本轮临时目录，不改变待测镜像、执行器或网关响应；切换渠道后按正常流程清除候选。
            state.mkdir(mode=0o700)
            notes = ("## What's Changed\n"
                     "* Improve billing accuracy by @tester in https://github.com/XGrowthLab/xhub/pull/429\n"
                     "* Add monthly budgets by @tester in https://github.com/XGrowthLab/xhub/pull/431\n\n"
                     "**Full Changelog**: https://github.com/XGrowthLab/xhub/compare/v0.1.0-beta.4...v0.1.0-beta.7")
            write_json(state / "state.json", {
                "stage": "idle", "channel": "beta", "checked_at": int(time.time()),
                "checked": {"manifest": incompatible, "notes": notes},
            })
        out = resources.enter_context((directory / "agent.log").open("w"))
        agent_args = [
            sys.executable, "-B", str(agent_path), "--compose", str(compose), "--project", project,
            "--state-dir", str(state), "--socket", str(ipc), "--manifest-file", str(feed),
            "--enable-channel-switch", "--namespace", registry + "/xhub", "--health-url", gateway_url,
            "--health-url", console_url, "--health-timeout", "7",
        ]
        agent = subprocess.Popen(agent_args, stdout=out, stderr=out, cwd=ROOT)
        resources.callback(stop, agent)
        wait_for(ipc.exists)
        args = sys.argv[1:] or ["bash", "scripts/e2e.sh", "version-update.test.ts"]
        env = {
            **os.environ, "E2E_VERSION_CACHED_NOTES": "1" if check_denial else "0", "E2E_VERSION_UPDATE": "1", "XHUB_UPDATE_SOCKET": str(ipc), "E2E_VERSION_FEED": str(feed),
            "E2E_VERSION_GATEWAY_URL": gateway_url, "E2E_VERSION_CONSOLE_URL": console_url,
            "E2E_VERSION_BASE": base["version"], "E2E_VERSION_TARGET": update["version"],
            "E2E_PORTABLE_CONSOLE": "1", "E2E_ENTERPRISE_FIXTURE": "0",
        }
        print("Running browser against the updater, real Compose services, PostgreSQL and Redis", flush=True)
        result = subprocess.run(args, cwd=ROOT, env=env)
        if result.returncode:
            out.flush()
            print((directory / "agent.log").read_text()[-2500:], file=sys.stderr)
            return result.returncode
        for service in ("postgres", "redis"):
            assert run(*compose_args, "ps", "-q", service) == ids[service], f"{service} was replaced"
        assert run(*postgres, "-c", "SELECT label FROM rollout_marker;") == "original"
        assert run(*redis, "GET", "rollout-marker") == "original"
        saved = json.loads((state / "state.json").read_text())
        expected = update if expansion else base
        error = None if expansion else "rolled_back"
        assert saved["current"] == expected and saved["error"] == error and not saved.get("pending")
        if expansion:
            assert not saved.get("previous")
        assert endpoint(gateway_url) == endpoint(console_url) == expected["version"]
        stop(agent)
        agent = subprocess.Popen(agent_args, stdout=out, stderr=out, cwd=ROOT)
        resources.callback(stop, agent)
        status = wait_for(lambda: json.loads(run("curl", "-fsS", "--unix-socket", str(ipc), "http://localhost/status", timeout=4)))
        assert status["current"] == expected["version"] and status["error"] == error and status["channel"] == "beta"
        print("Verified application update, durable state after updater restart, untouched PostgreSQL and Redis", flush=True)
        return 0


def publish_fixed_ports(services):
    """为测试项目保留两个不同回环端口，返回替换端口后的 Compose 服务定义。"""
    import socket

    with ExitStack() as stack:
        for service in ("gateway", "console"):
            sock = stack.enter_context(socket.socket())
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
            services[service]["ports"] = [f"127.0.0.1:{port}:80"]
    return services


if __name__ == "__main__":
    raise SystemExit(main())
