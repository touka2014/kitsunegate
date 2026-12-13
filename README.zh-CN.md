<p align="center">
  <img src="public/kitsunegate-mark.svg" width="128" alt="KitsuneGate">
</p>

<h1 align="center">KitsuneGate</h1>

<p align="center"><a href="README.md">English</a> · 简体中文</p>

KitsuneGate 为每个代理组提供独立的 SOCKS5 端口。下图中，端口 `11080` 把新连接分配给两个节点，`11081` 在主节点故障时切换到备用节点，`11082` 始终使用指定节点。你可以随时调整各个端口背后的线路，客户端的代理设置保持不变。

[快速开始](#快速开始) · [流量分析与节点测速](#流量分析与节点测速) · [升级](#升级) · [Third Tail 发布说明](docs/releases/v0.3.0.zh-CN.md)

![三个代理组分别使用负载均衡、故障回退和指定节点](docs/screenshots/proxy-groups.png)

## 工作原理

在 Linux 上，HAProxy 通过各组的监听端口接收 TCP 连接，Xray 负责连接选中的出站节点。你可以导入分享链接、手动填写节点信息，或直接粘贴 Xray 出站配置的 JSON。支持的协议包括 VLESS、VMess、Shadowsocks、Trojan、Hysteria2 和 SOCKS。

| 策略 | 如何处理新连接 |
| --- | --- |
| 负载均衡 | 在健康节点之间按加权最少连接、轮询或随机方式分配。 |
| 故障回退 | 优先使用优先级最高的健康节点，故障时依次尝试后续节点。优先级数字越小，顺序越靠前。 |
| 延迟优选 | 当前节点健康时，只有在它已使用至少一分钟，且同一候选节点连续两次检测的延迟优势都超过设定的容差时，才会切换。当前节点失效时可以立即切换。 |
| 指定节点 | 始终使用你选定的节点。 |

健康检测会通过各个节点访问指定的 HTTP 或 HTTPS 地址。配置多个检测地址后，前一个地址访问失败时会尝试下一个，减少检测网站故障带来的误判。如果希望节点故障时代理组仍然可用，请添加备用节点，并选择允许切换的策略。

KitsuneGate 会在应用新配置前进行验证。如果一个组的配置未能保存，另一个组正在进行的下载仍可通过原连接完成。

## 快速开始

在 Linux 上安装 Docker Engine，支持 AMD64 和 ARM64。默认配置使用宿主机网络，面板和各组端口直接监听在宿主机上。管理密码保护的是 `8080` 端口上的管理面板。**SOCKS5 端口接受无需密码的 TCP 连接，UDP 默认关闭。** 请仅允许可信客户端访问代理端口，并限制管理面板的访问范围。通过不可信网络管理时，请使用 HTTPS。

### 使用 Docker Compose

在空目录中下载 [Compose 文件](docker-compose.yml)。

```bash
curl -fsSLO https://raw.githubusercontent.com/touka2014/kitsunegate/main/docker-compose.yml
```

在同一目录创建 `.env` 文件，将 `KITSUNEGATE_ADMIN_PASSWORD` 设为独立的管理密码。默认用户名为 `kitsunegate`，可通过 `KITSUNEGATE_ADMIN_USER` 修改。

```bash
docker compose pull
docker compose up -d --no-build
```

Compose 默认拉取 `ghcr.io/touka2014/kitsunegate:latest`。如需固定版本，请从[已发布版本](https://github.com/touka2014/kitsunegate/releases)中选择，在 `.env` 中将 `KITSUNEGATE_IMAGE` 设为完整镜像名。镜像标签省略版本号开头的 `v`，示例见[升级](#升级)。

### 使用 Docker CLI

如果使用 `docker run`，请先按上面的说明准备 `.env` 文件，再运行以下命令。

```bash
docker run -d --name kitsunegate --restart unless-stopped \
  --network host --env-file .env \
  -v "$PWD/deployment-data:/app/data" \
  ghcr.io/touka2014/kitsunegate:latest
```

### 连接客户端

1. 将 `<server-host>` 换成服务器地址，打开 `http://<server-host>:8080` 并登录。
2. 在**代理组**中选择一个组，设置监听地址和端口，添加出站节点。
3. 运行健康检测。节点健康后，在客户端填写该组可访问的 SOCKS5 地址和端口。
4. 打开**总览**，查看这个端口的连接数和流量。

## 流量分析与节点测速

发现流量峰值时，在**流量趋势**图上拖选这段时间。**端口流量排行**会按这段时间内各端口的上传和下载总量重新排序。你可以继续放大、退回上一次选择、返回实时视图，也可以在保留的历史记录内直接输入起止时间。

![一小时内的流量趋势，以及同一时段三个示例代理组的端口流量排行](docs/screenshots/overview.png)

打开**全部节点**，在要检查的节点上选择**节点测速**。选好下载测速源和传输上限后，可以看到下载速度、上传速度、空闲延迟和上传期间的延迟。上传和延迟测试使用 Cloudflare。测速会消耗实际流量，仅在你手动启动时运行。

## 故障恢复与日常维护

如果 Xray 或 HAProxy 意外退出，KitsuneGate 会逐步延长重试间隔，在五分钟内最多尝试恢复五次。发生故障的进程所承载的连接可能需要重新建立。可在**系统设置**中查看最近一次意外退出，在**运行日志**中查看详情。

| 接口 | 检查内容 |
| --- | --- |
| `/readyz` | 代理引擎是否在运行。 |
| `/readyz?maintenance=1` | 同时检查代理引擎、过期数据清理和备份状态。容器健康检查使用这个接口。 |

**系统设置**会显示上次成功清理的时间和最近一份有效备份的时间。你还可以分别检查 Xray 和 HAProxy 的可用更新。每次检查会访问对应组件的官方发布页面，成功结果缓存十分钟。检查不会安装软件或重启服务。

### 数据与备份

以上两种容器启动方式都将数据保存在 `./deployment-data`。KitsuneGate 在启动时检查 SQLite 的完整性和外键，检查通过后每六小时复查一次。数据目录下的 `backups/` 保留最近三份通过验证的每日快照，日期按 UTC 计算。

请将数据库和加密密钥一起保管。使用自动生成的密钥时，快照会包含 `.secret` 文件。如果你自行向容器传入 `KITSUNEGATE_SECRET`，请单独保存它的值。建议在另一台主机上再留一份备份，以便磁盘故障后恢复。

## 升级

重启容器会短暂中断连接。使用 Compose 时，请先运行 `docker compose stop`，再备份 `./deployment-data/`、`.env` 和任何单独提供的密钥。保留现有挂载路径和监听设置。

*Third Tail* 镜像发布后，如需固定到此版本，请在 `.env` 中设置 `KITSUNEGATE_IMAGE=ghcr.io/touka2014/kitsunegate:0.3.0`，并在同一目录运行以下命令。

```bash
docker compose pull
docker compose up -d --no-build
docker compose ps
```

从 v0.1.x 升级时，请为从 sing-box 迁移至 Xray 预留时间。首次启动时，KitsuneGate 会检查已启用的节点，停用不兼容的节点，并将原因写入事件记录。你可以修改已保存的配置后重新启用节点。

## 从源码构建

要试用本地源码，请在 `.env` 中设置面板密码，并构建本地镜像。

```bash
KITSUNEGATE_IMAGE=kitsunegate:local docker compose up -d --build
```

本地开发使用 Node.js 24。核心安装脚本支持 Windows x64 和 Linux x64、ARM64，在 Linux 上需要安装 `unzip`。

```bash
npm ci
npm run core:install
npm run dev
```

打开 `http://localhost:3000`，使用 `kitsunegate` 登录。如果环境变量中没有设置 `KITSUNEGATE_ADMIN_PASSWORD`，本地 API 会生成密码并写入 `data/.admin-password`。

运行 `npm run lint` 和 `npm test` 检查改动。[隔离回归测试](.github/workflows/reliability.yml)在一次性 Linux 容器中运行，使用本地 SOCKS 上游。推送版本标签后，[发布工作流](.github/workflows/container.yml)会构建 AMD64 和 ARM64 镜像并创建 GitHub Release。

## 许可证

KitsuneGate 是一个独立项目，采用 [MIT 许可证](LICENSE)。
