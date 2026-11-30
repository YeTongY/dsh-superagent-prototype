# GHCR 发布镜像的 Reporter 浏览器

2026-11-30 排查发现，运行请求已授权浏览器，但线上镜像的 `DSH_SUPERAGENT_REPORTER_BROWSER=0`，Playwright 缓存为空。现有 Dockerfile 的 `REPORTER_BROWSER=1` 分支同时安装浏览器和系统依赖、设置运行时开关。发布工作流缺少这个构建参数。

Playwright 1.56.1 的 `install --with-deps chromium` 使用与库版本匹配的浏览器，并安装 Linux 依赖。复用现有镜像构建分支可以保持包和浏览器版本一致。自建镜像保留可选安装；GHCR 发布镜像固定启用。按本次构建的摘要分别在原生 amd64 与 arm64 上启动镜像，以默认用户在无网络环境中打开页面并截图，验证实际运行能力。[Playwright 容器说明](https://playwright.dev/docs/docker) · [Docker 多平台镜像](https://docs.docker.com/build/building/multi-platform/)
