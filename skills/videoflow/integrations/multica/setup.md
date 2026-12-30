# Multica Setup

在 Multica Agent 环境中启用 VideoFlow Skill 的前提条件与部署拓扑：

## 1. 环境约束（人类管理员一次性运维）
- 以下安装、绑定与 `.multica/environments.toml` 配置步骤均由**人类管理员在本地终端手动完成**；Agent 在运行时只消费已就绪的环境，**严禁自行安装、升级、覆写 skill 或修改服务配置**。
- 仅支持 `local_directory` + `in_place` 工作区模式。
- Skill 本地安装（任选其一，不从不可信远程 URL 直接导入；并非所有助手都接受 `.skill` 归档）：
  ```sh
  # 1. npm 本地安装导入（推荐）
  multica skill import --dir "$(vf skill path)" --output json
  # 2. 本地 Release 归档导入（模板，须先由管理员完成 SHA256 校验）
  multica skill import --file videoflow-skill-v<version>.skill --output json
  ```
  - 校验本地 `.skill` 归档：由人类管理员自行获取对应版本发布包与 `SHA256SUMS` 文件后，在本地执行完整性校验：
    ```sh
    version=<version>
    grep "  videoflow-skill-v${version}.skill\$" SHA256SUMS | shasum -a 256 -c -
    ```
    看到 `videoflow-skill-v<version>.skill: OK` 后再执行 `--file` 导入。在 Linux 上也可以使用 `sha256sum -c -`。
  - 离线环境：由管理员提前准备 `.skill` 归档与 `SHA256SUMS`，拷贝至目标机器完成本地校验后，再执行 `--file` 导入。
  - 绑定到 Agent：`multica agent skills add <agent-id> --skill-ids <skill-id>`，并用 `multica agent skills list <agent-id> --output json` 核验。
  - 升级 / 冲突处理：由人类管理员在终端手动移除或更新旧版本后重新执行本地导入（Agent 不得自行执行覆盖安装）。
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

### 2.1 冷启动仓库初始化（推荐使用 `vf init`）

先使用 `--dry-run` 预览布局与规则变更，确认无阻塞项后再执行写入；如需创建 `.multica/environments.toml`，添加 `--multica`。`vf init` 仅在必要时调用 `git init` 与 `git lfs install --local`，不会执行 `git add`、提交或历史迁移：

```bash
vf init --repo <project-dir> --multica --dry-run
vf init --repo <project-dir> --multica
```

若需手动初始化，也可使用原生 Git 与 Git LFS 命令：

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
