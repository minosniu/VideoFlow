# Multica Setup (v0.5.18)

在 Multica Agent 环境中启用 VideoFlow Skill 的前提条件与部署拓扑：

## 1. 环境约束
- 仅支持 `local_directory` + `in_place` 工作区模式。
- Skill 安装：将 `skills/videoflow/` 注册到目标 Agent。
- 工具链：
  - `node` >= 22.13.0
  - `git` 与 `git-lfs`
  - `vf` 已安装到 daemon `PATH`（执行 `npm run build` 后通过 `npm link` 安装，或临时使用 `node <abs>/dist/cli.js`）
  - OpenMontage（执行试剪与导出时必需）

## 2. 拓扑 A：本地 Multica Daemon（`http://localhost:$MULTICA_PORT`）

在视频仓库根目录创建 `.multica/environments.toml`：

```toml
[environments.videoflow]
label = "VideoFlow GUI"
start = "vf serve --repo . --port $MULTICA_PORT"
ttl = "1h"
```

- 启动：`multica env start videoflow --output json`
- 停止：`multica env stop videoflow`
- Agent 调用：使用 `GET http://localhost:<port>/api/revision` 与 `/api/snapshots`，写请求携带同源 `Origin: http://localhost:<port>` 和 `Content-Type: application/json`。
- 注意：`http://localhost:<port>` 仅在运行 daemon 的本机可访问；向远端用户交付审片结果时，必须附带 720p proxy MP4 附件。

## 3. 拓扑 B：公网 HTTPS 反代（只读审片 / 远程访问）

- 固定端口监听 `127.0.0.1:<port>`，不直接对公网监听。
- 将 `VF_ACCESS_TOKEN`（≥ 16 字节随机字符串）写入仓库外的 `0600` 权限文件，启动时注入环境变量（`vf` 启动读取后立即 `delete process.env.VF_ACCESS_TOKEN`）。
- 启用 `--public-origin https://<your-domain>`（可重复，最多 8 个）与 `--read-only`。
- Nginx 反代必须透传原始 `Host`：
  ```nginx
  proxy_set_header Host $http_host;
  ```
- 不支持路径前缀路由（如 `/vf/`），必须使用独立域名根路径。
- 审片交付规则：同时提供 **720p proxy MP4 附件** 与不含 token 的深链接 `https://<your-domain>/?sha=<fullSha>&filter=all`。
