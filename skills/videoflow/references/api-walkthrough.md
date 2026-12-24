# VideoFlow API Walkthrough (v0.5.18)

## 1. 依赖预检（Preflight）

```bash
node -v && git --version && git lfs version && vf --version
git status -sb && git rev-parse HEAD
```

每次写入前重新核对当前分支、预期 `HEAD` 与目标路径。

## 2. 只读检索与修订轮询

- `GET /api/revision` — 返回 `{ revision, headSha, headRef, workspaceId, readOnly }`（最多 3 次 git 调用，已排除 `refs/stash` 与 `refs/multica/*`）。
- `GET /api/snapshots` — 获取提交图、`headSha`、`headRef`、`workspaceId` 与 `readOnly`。
- `GET /api/show?sha=<fullSha>` — 获取该提交下由 `filter=lfs` 判定的素材列表。
- `GET /api/media?sha=<fullSha>&path=<p>&oid=<oid>` — 读取本地 LFS 对象字节（支持 `Range`；返回 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: sandbox`；非音视频/图片返回 `Content-Disposition: attachment`）。
- `GET /api/graph/releases` — 读取发布标签祖先图与复用关系。
- `GET /api/release/preview?sha=<fullSha>` — 只读预览发布变更统计与未物化 LFS 对象。

## 3. 登录鉴权（启用 `VF_ACCESS_TOKEN` 时）

- `POST /api/auth/login` — 同源请求，请求体 `{ "token": "<VF_ACCESS_TOKEN>" }`；成功设置 `vf_auth_<port>` `HttpOnly; SameSite=Lax; Path=/` Cookie（`https:` origin 追加 `Secure`）。
- 也可使用请求头 `Authorization: Bearer <token>`。

## 4. 计划、应用与防漂移保存

- `POST /api/save/plan` — 同源请求（`Content-Type: application/json`），请求体仅包含 `workspaceId` 与 `items`。
- `POST /api/cart/preview` / `POST /api/cart/apply` / `POST /api/cart/release-applied` — 购物车预览、应用与解除旧锁定。
- `GET /api/save/status?requestId=<uuid>` — 对账未决保存请求。
- `vf save --repo <dir> --plan <file.json> --json` — 按保存计划提交快照。
- `vf save --repo <dir> --paths <paths...> --expect-head <sha> --expect-ref <HEAD|refs/heads/...> --message <msg> --json` — 防止并发下 `HEAD` 漂移（不匹配返回退出码 `30` / `BASE_CHANGED`）。

## 5. 发布与深链接交付

- `POST /api/release` 或 `vf release --repo <dir> --sha <fullSha> --tag <tag> [-m <msg>] --json` 创建本地附注标签。
- 深链接格式：`<preview-url>/?sha=<fullSha>&filter=all`（`filter` 仅支持 `all` 或 `releases`）。
- 审片交付必须同时附带 **720p proxy MP4 附件** 与无令牌深链接。
