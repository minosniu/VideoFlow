# 外网共享 VideoFlow GUI（Cloudflare Tunnel 方案）

本指南介绍如何在**不暴露宿主机远程登录（SSH / 桌面共享）**、**不与本机 VPN（如 Clash Verge / Surge）产生路由冲突**的前提下，将本地运行在 Mac Mini / Linux 上的 `vf serve` GUI 安全共享给同事或客户审片。

---

## 为什么选择 Cloudflare Tunnel

- **不暴露系统权限**：仅转发本地 `127.0.0.1:<port>` 的 HTTP 服务，宿主机无需公网 IP，也无需开启 SSH / VNC / 路由器端口映射。
- **与本机代理/VPN 零冲突**：`cloudflared` 是普通出站进程，不创建虚拟网卡（`utun`），不修改系统路由表和 DNS，与 Clash Verge、Surge、公司 VPN 天然共存。
- **强制鉴权与只读隔离**：`vf serve` 在配置 `--public-origin` 时强制校验 `VF_ACCESS_TOKEN`（至少 16 字节）并弹出登录页；配合 `--read-only` 可确保远端仅可浏览与审片，无法改动工作区或提交。
- **沙箱化、零残留**：使用临时隧道（Quick Tunnel）时，按 `Ctrl+C` 即同时销毁进程、密码与临时域名，不在本机留下常驻配置。

---

## 前置准备

1. **安装 `cloudflared`**：
   - macOS（Homebrew）：
     ```bash
     brew install cloudflared
     ```
   - 其他平台请参考 Cloudflare 官方安装包。
2. **确认 `vf` 可用**：
   ```bash
   vf --version
   ```
   （如果未全局安装 `vf`，脚本会自动回退使用仓库内的 `node dist/cli.js`，请先执行 `npm run build`。）
3. **本机安全建议**：
   在 macOS「系统设置 → 通用 → 共享」中保持关闭 **远程登录（SSH）** 与 **屏幕共享（VNC）**。

---

## 方式 A：一键临时外网共享（Quick Tunnel，免域名、免账号）

适合日常审片、临时演示或快速验证。无需 Cloudflare 账号，也无需购买域名。

### 1. 基本用法（推荐：默认只读 + 内存临时密码）

```bash
scripts/share-cloudflare.sh --repo /path/to/your/video-repo
```

脚本会自动完成以下流程：
1. 在前台拉起 `cloudflared tunnel --url http://127.0.0.1:4174`，获取一个随机公网 HTTPS 域名（形如 `https://xxxx.trycloudflare.com`）。
2. 在内存中生成一个 48 位随机 `VF_ACCESS_TOKEN`（不落盘）。
3. 启动 `vf serve --repo <dir> --port 4174 --public-origin <临时域名> --read-only`。
4. 在终端打印 **远程访问地址** 与 **本次临时密码**。

### 2. 双端口分权（本机完整读写 + 同事远程只读）

如果你希望自己在宿主机上继续完整操作（Apply / Save / Release），而同事只通过外网链接只读审片，可以追加 `--local-port`：

```bash
scripts/share-cloudflare.sh --repo /path/to/your/video-repo --local-port 4173
```

- **你自己用**：`http://127.0.0.1:4173`（完整权限，免密码，不对外暴露）。
- **同事远程用**：终端打印的 `https://xxxx.trycloudflare.com`（需输密码，`--read-only` 只读）。

### 3. 允许远程同事写入（Apply / Save / Release）

如果确实需要同事也能在 GUI 里操作写入，显式加上 `--read-write`：

```bash
scripts/share-cloudflare.sh --repo /path/to/your/video-repo --read-write
```

### 4. 使用固定密码文件（可选）

如果不想每次启动都给同事发新密码，可以把密码保存在仓库**之外**的 `0600` 文件里：

```bash
mkdir -p ~/.config/videoflow
openssl rand -hex 24 > ~/.config/videoflow/access_token
chmod 600 ~/.config/videoflow/access_token

scripts/share-cloudflare.sh \
  --repo /path/to/your/video-repo \
  --token-file ~/.config/videoflow/access_token
```

### 5. 脚本参数一览

| 参数 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `--repo <dir>` | 视频项目 Git/LFS 仓库路径（必填） | 无 |
| `--port <n>` | 供外网映射的本地 VF 端口 | `4174` |
| `--local-port <n>` | 额外启动一个仅本机可访问的完整权限端口 | 不启动 |
| `--read-write` | 关闭只读限制，允许远程执行写操作 | 默认只读（`--read-only`） |
| `--token-file <path>` | 从文件读取 `VF_ACCESS_TOKEN`（至少 16 字节） | 内存随机生成 |
| `--vf-bin <path>` | 指定 `vf` 可执行文件路径 | 自动检测 `vf` 或 `dist/cli.js` |
| `--timeout <sec>` | 等待 Cloudflare 分配域名的超时秒数 | `30` |

### 6. 停止与清理

在运行脚本的终端直接按 **`Ctrl+C`**，脚本会自动：
- 停止 `vf serve` 进程；
- 关闭 `cloudflared` 隧道（公网临时链接立即失效）；
- 删除临时日志文件，本机无残留。

---

## 方式 B：升级为长期固定域名（Named Tunnel + Access 邮箱白名单）

当团队需要长期固定网址（如 `https://vf.yourdomain.com`）时，可将临时隧道升级为 Cloudflare Named Tunnel：

1. 在 Cloudflare 托管一个域名，登录并创建命名隧道：
   ```bash
   cloudflared tunnel login
   cloudflared tunnel create vf-share
   cloudflared tunnel route dns vf-share vf.yourdomain.com
   ```
2. 准备仓库外的 `0600` 密码文件，并启动固定域名的 `vf serve`：
   ```bash
   VF_ACCESS_TOKEN="$(cat ~/.config/videoflow/access_token)" vf serve \
     --repo /path/to/your/video-repo \
     --port 4174 \
     --public-origin https://vf.yourdomain.com \
     --read-only
   ```
3. 运行隧道指向 `http://127.0.0.1:4174`：
   ```bash
   cloudflared tunnel run --url http://127.0.0.1:4174 vf-share
   ```
4. **推荐加固**：在 Cloudflare Zero Trust 后台（免费版支持最多 50 用户）为 `vf.yourdomain.com` 配置 **Access Policy**，仅放行指定同事邮箱（一次性验证码登录），形成「邮箱白名单 + VF Token」双层防护。

---

## 同事访问与安全注意事项

1. **登录方式**：同事在浏览器打开 HTTPS 链接，首次访问会看到 VideoFlow 登录页，输入密码即可；登录成功后浏览器通过 `HttpOnly; Secure; SameSite=Lax` Cookie 保持会话。
2. **分享深链接规范**：
   - 正确格式：`https://<domain>/?sha=<fullSha>&filter=all`（或 `filter=releases`）。
   - **严禁**把 `VF_ACCESS_TOKEN` 或任何密码参数拼接在链接中。
3. **不支持路径前缀**：`vf serve` 必须挂在独立域名根路径（如 `https://vf.yourdomain.com`），不支持反代到子路径（如 `/vf/`）。
4. **注意 `trycloudflare.com` 稳定性**：Quick Tunnel 域名每次重启都会变化，且不提供 SLA 保证；高频或长期协作建议按方式 B 绑定自有域名。
