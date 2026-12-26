# VideoFlow API Walkthrough (v0.5.23)

## 1. 依赖预检（Preflight）

```bash
node -v && git --version && git lfs version && vf --version
git status -sb && git rev-parse HEAD
```

每次写入前重新核对当前分支、预期 `HEAD` 与目标路径。

## 2. 只读检索与修订轮询

- `GET /api/revision` — 返回 `{ revision, headSha, headRef, workspaceId, readOnly }`（最多 3 次 git 调用，已排除 `refs/stash` 与 `refs/multica/*`）。
- `GET /api/snapshots` — 获取提交图、`headSha`、`headRef`、`workspaceId` 与 `readOnly`。
- `GET /api/show?sha=<fullSha>` — 获取该提交下由 `filter=lfs` 判定的素材列表以及 `textArtifacts`（`artifacts/` 下的非 LFS 文本产物与 `.videoflow/sources.json`）。
- `GET /api/artifact?sha=<fullSha>&path=<p>` — 只读获取单个文本产物（响应含 `X-Content-Type-Options: nosniff`、`Cache-Control: no-store`）。错误矩阵：`400 INVALID_REQUEST`（缺参/非法 SHA）、`400 INVALID_PATH`（非法或非规范路径）、`403 ARTIFACT_FORBIDDEN`（非白名单根目录/敏感路径/不允许扩展名/LFS 指针）、`404 ARTIFACT_NOT_FOUND`（提交或文件不存在、symlink/非 blob）、`415 NOT_TEXT`（含 NUL 或非法 UTF-8）、`422 ARTIFACT_TOO_LARGE`（> 256 KB）、`401 UNAUTHORIZED`（启用令牌且未认证）。
- `GET /api/media?sha=<fullSha>&path=<p>&oid=<oid>` — 读取本地 LFS 对象字节（支持 `Range`；返回 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: sandbox`；非音视频/图片返回 `Content-Disposition: attachment`）。
- `GET /api/graph/releases` — 读取发布标签祖先图与复用关系。
- `GET /api/release/preview?sha=<fullSha>` — 只读预览发布变更统计与未物化 LFS 对象。

## 3. 登录鉴权（启用 `VF_ACCESS_TOKEN` 时）

- `POST /api/auth/login` — 同源请求，请求体 `{ "token": "<VF_ACCESS_TOKEN>" }`；成功设置 `vf_auth_<port>` `HttpOnly; SameSite=Lax; Path=/` Cookie（`https:` origin 追加 `Secure`）。
- 也可使用请求头 `Authorization: Bearer <token>`。

## 4. 计划、应用与防漂移保存

- `POST /api/save/plan` — 同源请求（`Content-Type: application/json`），请求体包含 `workspaceId`（必选）以及可选的 `items` 与 `drops`（两者之和须在 `1..500`；示例见 `../examples/save-plan-request-drops.json`）。`drops` 相关阻断错误码（HTTP `409`）：`DROP_NOT_IN_HEAD`、`DROP_NOT_LFS`、`DROP_OID_MISMATCH`、`DROP_WORKTREE_MODIFIED`、`DROP_ADD_SAME_OID`、`TARGET_STAGED`、`SECRET_PATH`；提交后工作区同步失败仅返回 `warning: "WORKTREE_SYNC_FAILED"` 与手动修复 `hint`。
- `POST /api/cart/preview` / `POST /api/cart/apply` / `POST /api/cart/release-applied` — 购物车预览、应用与解除旧锁定（`/api/cart/release-applied` 不接受 `drops`）。
- `GET /api/save/status?requestId=<uuid>` — 对账未决保存请求。
- `vf save --repo <dir> --plan <file.json> --json` — 按保存计划提交快照。
- `vf save --repo <dir> --paths <paths...> --expect-head <sha> --expect-ref <HEAD|refs/heads/...> --message <msg> --json` — 防止并发下 `HEAD` 漂移（不匹配返回退出码 `30` / `BASE_CHANGED`）。

## 5. 发布与深链接交付

- `POST /api/release` 或 `vf release --repo <dir> --sha <fullSha> --tag <tag> [-m <msg>] --json` 创建本地附注标签。
- 深链接格式：`<preview-url>/?sha=<fullSha>&filter=all`（`filter` 仅支持 `all` 或 `releases`）。
- 审片交付必须同时附带 **720p proxy MP4 附件** 与无令牌深链接。

## v0.5.24 API Updates

- `GET /api/show?sha=&compareTo=HEAD` now includes `baseSize` alongside `baseOid` for `diffStatus: "modified"`.
- `POST /api/save` and `GET /api/save/status` include `syncStatus` (`completed` | `needs_review`) and optional `pendingSteps`.
- New 409 error codes: `REQUEST_MISMATCH` (CLI exit 30) and `REPLACE_PAIR_INVALID`.
- See `examples/save-plan-replace-v0524.json` for a replace-pair payload, `syncStatus` response, and `REQUEST_MISMATCH` example.

## v0.5.25 API Updates

- `GET /api/show?sha=<B>&compareTo=<A>` now also returns `onlyInBase` (valid assets present only in A, excluding paths invalid in B), `baseInvalid` (A's invalid entries), and `baseLocalAvailable` on `diffStatus: "modified"` items.
- When `sha === compareTo`, `onlyInBase` is `[]` and `baseInvalid` copies `invalid` using a single tree enumeration.
- See `examples/show-compare-v0525.json` for an example response.
