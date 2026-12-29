# Multica Setup

在 Multica Agent 环境中启用 VideoFlow Skill 的前提条件与部署拓扑：

## 1. 环境约束
- 仅支持 `local_directory` + `in_place` 工作区模式。
- Skill 安装（任选其一，始终指向具体 tag 而非 `main`；并非所有助手都接受 `.skill` 归档）：
  ```sh
  # 1. GitHub URL 导入（模板）
  multica skill import --url https://github.com/minosniu/VideoFlow/tree/v<version>/skills/videoflow --output json
  # 2. Release 归档导入（模板）
  multica skill import --file videoflow-skill-v<version>.skill --output json
  # 3. npm 本地安装导入
  multica skill import --dir "$(vf skill path)" --output json
  ```
  - 下载与校验 `.skill` 归档：
    ```sh
    version=<version>
    base="https://github.com/minosniu/VideoFlow/releases/download/v${version}"
    curl -fsSLO "$base/videoflow-skill-v${version}.skill"
    curl -fsSLO "$base/SHA256SUMS"
    grep "  videoflow-skill-v${version}.skill\$" SHA256SUMS | shasum -a 256 -c -
    ```
    看到 `videoflow-skill-v<version>.skill: OK` 后再执行导入。在 Linux 上也可以使用 `sha256sum -c -`。
  - 离线环境：断网前先下载 `.skill` 归档和 `SHA256SUMS` 两个文件，拷到目标机器后先完成校验，再执行 `--file` 导入。
  - 绑定到 Agent：`multica agent skills add <agent-id> --skill-ids <skill-id>`，并用 `multica agent skills list <agent-id> --output json` 核验。
  - 升级 / 冲突处理：重新执行导入并附加 `--on-conflict overwrite`（仅创建者可执行，保留 skill ID 与已有 Agent 绑定；`skill refresh` 仅重拉原 tag URL，不会切换版本）。
- 工具链：
  - `node` >= 22.13.0
  - `git` 与 `git-lfs`
  - `vf` 已安装到 daemon `PATH`（推荐 `npm i -g videoflow`，或源码 `npm run build && npm link`）
  - OpenMontage（执行试剪与导出时必需）

## 2. 拓扑 A：本地 Multica Daemon（`http://localhost:$MULTICA_PORT`）

在视频仓库根目录创建 `.multica/environments.toml`：

```toml
[environments.videoflow]
label = "VideoFlow GUI"
start = "vf serve --repo . --port $MULTICA_PORT"
url = "http://localhost:$MULTICA_PORT"
ttl = "24h"
```

- 启动：`multica env start videoflow --output json`
- 停止：`multica env stop videoflow`
- Agent 调用：使用 `GET http://localhost:<port>/api/revision` 与 `/api/snapshots`，写请求携带同源 `Origin: http://localhost:<port>` 和 `Content-Type: application/json`。
- 注意：`http://localhost:<port>` 仅在运行 daemon 的本机可访问；向远端用户交付审片结果时，必须附带 720p proxy MP4 附件。

### 2.1 冷启动仓库初始化（不使用 `vf init`）

VideoFlow 当前 CLI **不存在 `vf init` 子命令**（仅支持 `serve`、`save`、`releases`、`release`）。请使用原生 Git 与 Git LFS 命令完成冷启动初始化：

```bash
mkdir -p <project-dir> && cd <project-dir>
git init -b main
git config user.name "VideoFlow Agent"
git config user.email "agent@videoflow.local"
git lfs install --local

cat > .gitattributes <<'EOF'
*.mp4 filter=lfs diff=lfs merge=lfs -text
*.mov filter=lfs diff=lfs merge=lfs -text
*.webm filter=lfs diff=lfs merge=lfs -text
*.wav filter=lfs diff=lfs merge=lfs -text
*.mp3 filter=lfs diff=lfs merge=lfs -text
*.m4a filter=lfs diff=lfs merge=lfs -text
*.ogg filter=lfs diff=lfs merge=lfs -text
*.flac filter=lfs diff=lfs merge=lfs -text
*.png filter=lfs diff=lfs merge=lfs -text
*.jpg filter=lfs diff=lfs merge=lfs -text
*.jpeg filter=lfs diff=lfs merge=lfs -text
*.webp filter=lfs diff=lfs merge=lfs -text
*.svg filter=lfs diff=lfs merge=lfs -text
EOF

cat > .gitignore <<'EOF'
renders/proxy-*.mp4
.cache/
tmp/
*.tmp
.env
.env.*
.DS_Store
EOF

mkdir -p .multica
cat > .multica/environments.toml <<'EOF'
[environments.videoflow]
label = "VideoFlow GUI"
start = "vf serve --repo . --port $MULTICA_PORT"
url = "http://localhost:$MULTICA_PORT"
ttl = "24h"
EOF
```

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
