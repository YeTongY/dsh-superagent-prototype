# 011 Docker 部署与自举

本文说明如何在 Linux 宿主机上运行 dsh-superagent 容器，并把部署仓库登记为第一个项目。方案使用 Docker 的 host 网络，需要 Docker Engine 与 Docker Compose v2。

## 设计取舍

调研了 Docker 官方 Node.js 容器指南和多阶段构建文档，以及 OpenHands 的 Agent 镜像。采用锁文件安装、构建与运行依赖分层、健康探针和非 root 运行等原则。OpenHands 面向多服务和沙箱工作流，本项目只需一个 DSH Web profile 和一个 Agent bundle，因此没有引入它的 Supervisor、入口网关或沙箱机制。

- Docker Node.js 容器指南：https://docs.docker.com/guides/nodejs/containerize/
- Docker 多阶段构建：https://docs.docker.com/build/building/multi-stage/
- OpenHands Agent 镜像：https://github.com/All-Hands-AI/OpenHands/blob/main/docker/Dockerfile
- DSH CLI：https://www.npmjs.com/package/@deepseek-ai/dsh/v/0.2.1-rc.3

实际检查 DSH 0.2.1-rc.3 的 CLI 后确定：首次创建 superagent Web profile 并链接 bundle；后续启动不能再次使用会替换 profile 的 from-default-profile 选项。容器入口检测已有 profile，遇到不完整目录或来源不同的 bundle 会停止并提示检查。

## 自动构建与发布镜像

GitHub Actions 复用仓库现有的 Dockerfile 和构建参数，构建 `linux/amd64` 与 `linux/arm64` 镜像，并把两种架构发布到同一个 GitHub Packages 容器包。GHCR 镜像地址使用小写的 GitHub 仓库全名，本仓库的 fork 对应 `ghcr.io/yetongy/dsh-superagent-prototype`。

| 推送内容 | GHCR 镜像标签 |
| --- | --- |
| `main` 提交 | `edge` |
| `test/*` 分支提交，如 `test/docker-publish` | 分支名转换为 Docker 标签，如 `test-docker-publish` |
| 带 `v` 前缀的 Git 标签，如 `v0.1.0` 或 `v0.1.0-rc.1` | 同名标签，如 `v0.1.0` 或 `v0.1.0-rc.1` |

每次构建也会发布 `sha-<完整提交 SHA>` 标签，便于从提交定位镜像。需要固定到某次构建的产物时，可使用 Actions 构建记录输出的镜像摘要。

流水线使用 Actions 自动提供的 `GITHUB_TOKEN` 发布，首次发布的容器包默认是私有的。拉取私有镜像前，请使用具备该包读取权限的 GitHub 账号和带 `read:packages` 权限的 classic PAT 登录 `ghcr.io`。包的可见性和访问权限在 GitHub Packages 页面管理。

```sh
docker pull ghcr.io/yetongy/dsh-superagent-prototype:test-docker-publish
```

参考 GitHub 官方的 GHCR 发布流程，使用 Docker 官方 Actions 生成镜像标签和来源信息、登录并推送。Open WebUI 的流水线同样将分支与版本标签发布到 GHCR，并以多架构镜像提供下载。本项目只有一种镜像配置，用一次 Buildx 构建生成两种架构的清单。

- [GitHub Actions 发布 Docker 镜像](https://docs.github.com/en/actions/tutorials/publish-packages/publish-docker-images)
- [GitHub Container Registry 认证与访问权限](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)
- [Open WebUI 镜像发布流水线](https://github.com/open-webui/open-webui/blob/40b1c561a5d45cabd258aa06d164bbc3e080696c/.github/workflows/docker.yaml)

## 数据与网络

镜像固定为 Node 24 Debian slim，内含 DSH CLI、pnpm、Git、Python、tmux、GitHub CLI、glab 和固定为 1.0.90 的官方 `lark-cli`。gh、glab 与 lark-cli 均固定版本并在构建时核对 SHA-256。运行用户 UID/GID 为 1000:1000。

持久数据放在同一个宿主目录中：

| 路径 | 内容 |
| --- | --- |
| /data/dsh | DSH profile、Session 与模型凭据 |
| /data/superagent | Superagent SQLite、命令环境、Ticket 状态与 Worker 工作目录 |
| /data/gh | GitHub CLI 登录目录；首个自举项目使用 /data/gh/self |
| /data/glab | GitLab CLI 登录目录 |
| /data/lark | 飞书 CLI 配置与 Linux 加密凭据；初始化步骤见[006 部署说明](006-deployment.md) |
| /data/work | 项目可配置的独立 clone/worktree 目录 |

Compose 使用 `network_mode: host`。管理 Web 服务和 Reporter 入口均保留本机回环限制，管理 Web 服务监听 `127.0.0.1:3082`。容器沿用宿主机的网络路由。需要 HTTP 代理时，通过 Compose 运行时环境或 ProjectSource 设置传入。远程访问时，使用部署环境批准的访问方式，并保持服务监听回环地址。

## 在 Linux 宿主机上构建与启动

先把干净工作树放到宿主机的独立发布目录。下例用 `$HOME/superagent-deploy` 作为部署根目录，`release/` 存放源码，`shared/` 存放持久数据和备份。发布目录应包含 `Dockerfile`、`.dockerignore`、`compose.yaml`、`docker/`、`package.json`、`pnpm-lock.yaml`、源码、构建配置及 `cordis.patch.yml`。排除 `.git`、`node_modules`、`.data`、模型或 CLI 凭据及真实 `runtime.env`。

    DEPLOY_ROOT="$HOME/superagent-deploy"
    cd "$DEPLOY_ROOT/release"
    DATA="$DEPLOY_ROOT/shared/data"
    sudo install -d -o 1000 -g 1000 -m 0750 "$DATA" "$DATA/dsh" "$DATA/superagent" \
      "$DATA/gh/self" "$DATA/glab" "$DATA/lark/config" "$DATA/lark/data" "$DATA/work"
    export DSH_SUPERAGENT_DATA_DIR="$DATA"
    docker compose build
    docker compose up -d
    docker compose ps
    docker compose exec superagent /usr/local/bin/dsh-superagent-entrypoint doctor
    docker compose exec superagent /usr/local/bin/dsh-superagent-entrypoint status

docker compose build 使用多阶段构建，容器镜像保留已构建的产品 bundle 与运行依赖。若构建主机要求代理，使用 Docker 支持的 HTTP_PROXY、HTTPS_PROXY BuildKit 参数临时传入；这些参数不会成为应用默认代理配置。运行时代理则放在 docker/runtime.env 或项目 Source 的环境设置中。

最终运行镜像安装 DSH CLI 时，Dockerfile 使用 npm 11 的 `--allow-scripts` 显式许可经过检查的安装生命周期脚本。npm 默认可能跳过未许可依赖的脚本，导致安装看似完成但 native 依赖或子进程 helper 不完整。当前允许列表对应 DSH `0.2.1-rc.3` 的依赖：`@deepseek-ai/dsh-subprocess-local` 恢复 node-pty helper 的可执行位，`koffi` 安装 native 绑定，`node-pty` 检查预构建或回退编译并完成安装清理，`protobufjs` 检查依赖版本兼容性；`@google/genai` 的 `preinstall` 仅是 no-op。更换 DSH 版本或依赖树后，应先检查 npm 报告的脚本并审查具体内容，再按需调整允许列表；不要无差别开放所有依赖脚本。

docker compose ps 的 Docker health 表示 Runtime 的 ready 或 paused，不会把 setup 等待误报成服务宕机。doctor 检查 CLI 和 profile 安装，status 展示 Runtime 健康与 setup 问题。模型没配置、ProjectSource 未注册或 CLI 未登录时，服务可以正常启动等待设置；这不表示 Agent 已能接单。

DSH 启动日志可能打印带 `?token=...` 的登录 URL，因此 `docker compose logs` 的输出可能包含可用于登录的临时凭据。只在本人受控的终端查看日志；分享日志、截图或错误上下文前，先删除或替换 URL 中的 token 值及其他凭据，并复查脱敏结果。

确认 profile 后，首次在 DeepSeek Harness 的 Settings → Models 配置并选择模型。DSH 的 Models 页面会将 API key 放在 /data/dsh/.credentials.yaml，这是持久数据；同时保护宿主数据目录的读取权限。模型 key 也可由 Docker 运行时 Secret/环境变量提供，但不要放入 Dockerfile、Git 或被提交的 Compose 文件。

## Reporter 浏览器

GHCR 发布的 amd64 和 arm64 镜像均内置并启用 Reporter 浏览器。发布工作流会在两种架构上分别拉取同一摘要对应的镜像，用默认的 `node` 用户启动 Chromium 并截图。部署端若覆盖 `DSH_SUPERAGENT_REPORTER_BROWSER`，请将其设为 `1` 以启用浏览器。

自行构建镜像时，浏览器安装仍为可选项。需要 Reporter 操作管理页面时，运行以下命令。

```sh
docker compose build --build-arg REPORTER_BROWSER=1
docker compose up -d
```

构建参数会安装与项目 Playwright 版本匹配的 Chromium 和系统依赖，同时设置运行时开关。浏览器进程以 `node` 用户使用临时上下文，结束后关闭。VPN 由宿主提供。

页面认证通过当前 DSH 官方 Connection 接口取得临时登录地址，并在浏览器内部完成 Cookie 交换，登录地址不会交给模型或普通日志。浏览器模型只接收管理面板的有界可访问树和结构化动作结果，不接收认证配置。浏览器安装会增加镜像体积和运行内存；应分别记录接口、UI、仿真和真实平台的测试证据。

## 首个项目：本项目的 GitHub fork

先在容器里登录专用 Agent GitHub 身份：

    docker compose exec -it -e GH_CONFIG_DIR=/data/gh/self superagent \
      gh auth login --hostname github.com
    docker compose exec -e GH_CONFIG_DIR=/data/gh/self superagent \
      gh api user --jq .login

用 `GH_CONFIG_DIR=/data/gh/self` 创建 GitHub ProjectSource。将示例中的 `owner` 换成有写权限的 fork 所有者，`configDir` 填 `/data/gh/self`，CLI 使用 `gh`。然后按返回的 ProjectSource ID 单独设置 Policy 允许名单，并从状态/来源页面确认身份、项目读取和写入能力。首个工作仓库需要支持写入。

以下管理 API 必须通过本机或 SSH 转发访问，示例展示创建项目的调用形状：

    curl --fail-with-body \
      -H 'Host: 127.0.0.1:3082' \
      -H 'x-orchestrator-request: 1' \
      -H 'Content-Type: application/json' \
      http://127.0.0.1:3082/orchestrator/api/projects \
      --data '{"provider":"github","enabled":true,"config":{"repository":"owner/dsh-superagent-prototype","cli":"gh","configDir":"/data/gh/self"}}'

初始化模型后，可由真实 DSH Main Session 路由一条有范围、可审查的请求，验证它能为该 fork 创建 Ticket 并启动 Worker。Worker 应使用独立 clone/worktree；运行中的 /opt/dsh-superagent 是发布目录，不能把它当作工单工作树覆盖。

## 本地 Reporter 自举验证

Reporter 默认关闭。确认自己通过 loopback 或 SSH 隧道访问后，创建未跟踪的 docker/runtime.env 并填入随机 Reporter capability，然后重启 Compose 服务：

    {
      printf '%s\n' 'DSH_SUPERAGENT_REPORTER_ENABLED=1'
      printf 'DSH_SUPERAGENT_REPORTER_TOKEN=%s\n' "$(openssl rand -hex 32)"
    } > docker/runtime.env
    chmod 600 docker/runtime.env
    docker compose up -d

通过 POST /orchestrator/reporter/scenarios 注册以首个 GitHub 项目 ID 为 project_source_id 的场景，再用 POST /orchestrator/reporter/events 提交动作；细节见[本地 Reporter 文档](010-local-reporter.md)。Reporter 动作走真实 Runtime/Engine，场景回复由本地 Sink 捕获。固定脚本仍可通过现有场景接口运行。自主测试使用 `POST /orchestrator/reporter/runs` 提交产品目标、项目和权限，在 DSH 中创建或恢复独立 Reporter Session。Reporter 优先使用 `xhigh`；仅在 DSH 当前默认精确模型路由声明支持时传入，否则沿用该路由支持的默认等级，并在管理页显示 Session 实际选择。启用 Reporter 不会自动发起测试；DSH Runtime 重启后复用同一 Session 与历史。Reporter 不设置专用超时提醒或模型预算停止器，取消由 DSH 原生 Session 生命周期处理。管理页展示摘要、完整报告和打开 Reporter Session 的入口。

检查行为和配置后移除 Reporter 开关与 Token 并重启。platform_pass 在本地 Reporter 中保持 null。真实 GitHub 评论交付、git push、分支保护和模型驱动自举是不同的验收步骤；不要把容器健康或本地 Reporter 通过当成它们已经通过。

## 更新、备份与回滚

发布新版本前，先确认没有 Executor 正在执行工作，并为当前镜像和完整持久数据目录创建可对应的备份。保留发布镜像标签，回滚时需要用它定位旧镜像。以下 `<旧版标签>` 和 `<新版标签>` 使用受控发布记录中登记的实际标签。在宿主机的发布目录中执行操作，并确认 `DSH_SUPERAGENT_DATA_DIR` 指向共享数据目录。示例把备份放在与数据目录同级的 `backups/` 中，该目录应位于源码和 Docker 构建上下文之外。

```sh
# 先为当前运行镜像保存不会被下一次构建覆盖的标签
docker image tag dsh-superagent:local dsh-superagent:<旧版标签>

# 正常停止容器后，再备份所有持久状态
docker compose down
BACKUP_DIR="$(dirname "$DSH_SUPERAGENT_DATA_DIR")/backups"
umask 077
install -d -m 0700 "$BACKUP_DIR"
chmod 0700 "$BACKUP_DIR"
BACKUP_FILE="$BACKUP_DIR/data-<旧版标签>.tar.gz"
tar -C "$(dirname "$DSH_SUPERAGENT_DATA_DIR")" \
  -czf "$BACKUP_FILE" "$(basename "$DSH_SUPERAGENT_DATA_DIR")"

# 构建并启动新版本
docker compose build
docker image tag dsh-superagent:local dsh-superagent:<新版标签>
docker compose up -d --no-build
docker compose ps
docker compose exec superagent /usr/local/bin/dsh-superagent-entrypoint status
```

验证新版本健康后，将镜像标签、源码包 SHA-256、配置版本和数据备份的绝对路径记入仓库外的受控发布记录。备份应包含完整 `data` 目录，这样 DSH profile、SQLite、Reporter 轨迹、CLI 配置和 Worker 工作目录保持为同一时间点。备份文件、`docker/runtime.env`、GH、glab 或模型凭据都不得提交到 Git、构建上下文或镜像；临时 `compose.override.yml` 也不得包含凭据。

需要回滚时，先停止容器并临时创建 `compose.override.yml`，将服务固定到已保留的旧镜像标签：

```sh
docker compose down
BACKUP_DIR="$(dirname "$DSH_SUPERAGENT_DATA_DIR")/backups"
BACKUP_FILE="$BACKUP_DIR/data-<旧版标签>.tar.gz"
cat > compose.override.yml <<'EOF'
services:
  superagent:
    image: dsh-superagent:<旧版标签>
EOF
docker compose up -d --no-build
docker compose ps
docker compose exec superagent /usr/local/bin/dsh-superagent-entrypoint status
```

只有旧版本明确支持当前 SQLite schema 时，才能直接复用当前数据目录。如果旧版本因 schema 版本较新而拒绝启动，或状态兼容性未经确认，应再次停止容器，将当前数据目录移到一旁留作诊断，再恢复与 `<旧版标签>` 配套的完整备份：

```sh
docker compose down
BACKUP_DIR="$(dirname "$DSH_SUPERAGENT_DATA_DIR")/backups"
BACKUP_FILE="$BACKUP_DIR/data-<旧版标签>.tar.gz"
mv "$DSH_SUPERAGENT_DATA_DIR" "${DSH_SUPERAGENT_DATA_DIR}.failed-<新版标签>"
tar -C "$(dirname "$DSH_SUPERAGENT_DATA_DIR")" -xzf "$BACKUP_FILE"
sudo chown -R 1000:1000 "$DSH_SUPERAGENT_DATA_DIR"
docker compose up -d --no-build
docker compose exec superagent /usr/local/bin/dsh-superagent-entrypoint status
```

恢复后用旧镜像启动并检查状态。不要让旧版本打开已被新版本迁移、且没有对应备份的数据。回滚验证完成后，可移除 `compose.override.yml`；该文件只用于本次回滚，下一次发布前应确认 Compose 指向预期镜像。

如只需停止服务，运行 `docker compose down`；数据仍保留在宿主目录中。不要执行 `docker compose down -v`，也不要删除 `/data`。从备份恢复时保持属主 1000:1000；容器不会覆盖现有 DSH profile。

## 自动拉取 GHCR 镜像并安全更新

### 方案调研与取舍

对比了社区常用的容器自动更新方案与宿主机受控脚本：

- `containrrr/watchtower` 已归档停止维护，在较新 Docker Engine API 下存在兼容问题；社区维护分支 `nickfedor/watchtower` 可作为替代，但这类通用工具会在容器内部直接重建，无法感知 `dsh-superagent` 是否仍有 Worker 在执行，也不能在停机窗口对宿主 `/data` 做一致性 tar 备份并在 SQLite 迁移/健康检查失败时恢复数据。
- `crazymax/diun` 仅负责发现镜像摘要更新并发出通知，实际停机备份与重建仍需宿主侧命令完成。
- 因此本仓库采用显式开启的宿主机脚本 [docker-auto-update](../scripts/docker-auto-update)，配合 [compose.yaml](../compose.yaml) 的 `DSH_SUPERAGENT_IMAGE` 参数运行；容器本身保持非 root、不挂载 `docker.sock`。

### 一次性准备

1. 在宿主机使用具备 GHCR `read:packages` 权限的账号登录，并将 GHCR 配置保存在部署目录或操作者账号下：

```sh
docker login ghcr.io
```

2. 准备好受控的环境变量文件（如 `$DEPLOY_ROOT/shared/update.env`，不要提交到 Git），指定镜像标签与数据目录：

```sh
DSH_SUPERAGENT_IMAGE=ghcr.io/owner/dsh-superagent-prototype:edge
DSH_SUPERAGENT_DATA_DIR=/srv/superagent-deploy/shared/data
```

### 手动检查与更新

```sh
# 仅拉取远端镜像清单并比对本地运行中的镜像 ID、Worker 负载，不停止容器
DSH_SUPERAGENT_IMAGE=ghcr.io/owner/dsh-superagent-prototype:edge \
  python3 scripts/docker-auto-update check

# 仅在镜像有变化且当前没有运行中的 Worker（load.running == 0）时更新
DSH_SUPERAGENT_IMAGE=ghcr.io/owner/dsh-superagent-prototype:edge \
  DSH_SUPERAGENT_DATA_DIR="$DEPLOY_ROOT/shared/data" \
  python3 scripts/docker-auto-update update
```

脚本执行顺序：加单实例文件锁 → `docker pull` → 比对容器当前运行镜像 ID → 如有运行中的 Worker 则返回 `deferred` 延后更新（可用 `--force` 跳过）→ 为当前镜像打 `dsh-superagent:rollback-<timestamp>` 标签 → `docker compose down` 正常停机 → 将数据目录备份为 `backups/data-auto-<timestamp>.tar.gz` → `docker compose up -d --no-build` → 轮询回环 `/orchestrator/api/state` 直到 `ready`/`paused`。若新容器超时或未就绪，自动停止新容器、恢复备份数据（原失败目录保留为 `*.failed-<timestamp>`）并切回回滚标签后以非零状态退出。

每次 `check` 或 `update` 结束时，脚本还会向 `<data-dir>/superagent/update-status.json` 原子写入脱敏后的巡检摘要（不含宿主机文件路径或凭据）。Web 管理面板的「设置 › 高级与限制」（及 DSH 插件管理页）会读取该状态并展示当前构建版本，同时提供只读的「检查更新」按钮查询 GHCR/GitHub 是否有新版本，并在需要时提示对应的宿主机更新命令。

### 宿主机定时任务（systemd / cron）

仓库在 [dsh-superagent-update.service](../examples/systemd/dsh-superagent-update.service) 和 [dsh-superagent-update.timer](../examples/systemd/dsh-superagent-update.timer) 提供了可直接改写路径的 systemd 模板：

```sh
sudo cp examples/systemd/dsh-superagent-update.* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now dsh-superagent-update.timer
```

若使用用户级 cron（每 15 分钟检查一次，日志写入部署目录外）：

```cron
*/15 * * * * cd /srv/superagent-deploy/release && . /srv/superagent-deploy/shared/update.env && /usr/bin/python3 /srv/superagent-deploy/release/scripts/docker-auto-update update >> /srv/superagent-deploy/shared/update.log 2>&1
```

| 现象 | 检查方法 |
| --- | --- |
| Compose 报数据目录缺失 | 确认 DSH_SUPERAGENT_DATA_DIR 是存在的绝对路径；Compose 禁止悄悄创建 root 属主目录。 |
| permission denied 写入 /data | 将整个持久目录及其子目录修正为 UID/GID 1000:1000，再启动容器。 |
| 服务状态 unhealthy | 运行 docker compose logs --tail=150 superagent 和容器内 status；Runtime error 会让健康检查失败，setup 等待不会。 |
| profile 不完整或 bundle 来源冲突 | 先备份数据目录，检查 /data/dsh/profiles/superagent/package.json；入口会拒绝覆盖或移除任何 profile。 |
| GH/glab 认证失败 | 在容器内用与 Source 相同的 GH_CONFIG_DIR 或 GLAB_CONFIG_DIR 运行 CLI 身份检查，并检查宿主代理、VPN、CA。 |
| 面板或 API 无法访问 | 先在宿主机上检查 `127.0.0.1:3082`，再检查部署环境的远程访问配置。 |

VPN、DNS 和代理由宿主机运维。若容器 health 通过而 Source 仍报网络或权限错误，应查看对应 CLI 与 Source 诊断；健康检查只判断 Runtime 是否可用。
