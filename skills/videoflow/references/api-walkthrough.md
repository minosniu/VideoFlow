# API Walkthrough (v0.5.10)

本文件给出从检索到试剪保存与发布的完整调用示例。所有写入操作前均须重新核对仓库路径、分支、预期 `HEAD` 与目标路径。

## 1. 启动或复用 `vf serve`

```bash
vf serve --repo <repo-dir> --port 0
# 记录返回的 URL，例如 http://127.0.0.1:43210
```

## 2. 只读检索

```bash
# 2.1 获取提交列表与 workspaceId / headSha / headRef
curl -s http://127.0.0.1:43210/api/snapshots

# 2.2 查看指定提交（完整 SHA）下的 LFS 素材
curl -s "http://127.0.0.1:43210/api/show?sha=<full-sha>"

# 2.3 读取 LFS 媒体字节（必须携带完整 SHA 与 OID）
curl -sS "http://127.0.0.1:43210/api/media?sha=<full-sha>&path=<url-encoded-path>&oid=<oid>" -o /dev/null
```

规则：
- 若 `/api/media` 返回缺失或 OID 不一致，立即停止，禁止用工作区同名文件替代。
- 若同一 OID 在多个提交出现，去重但保留全部来源提交记录。
- 若不同提交有同名但不同 OID 的素材，在汇报与目标路径中编号区分。

## 3. 构造保存计划（同源要求）

`server.ts` 强制校验同源请求头：`Host` 与 `Origin` 必须匹配 `http://127.0.0.1:<port>`，且 `Content-Type: application/json`。

```bash
curl -sS -X POST "http://127.0.0.1:43210/api/save/plan" \
  -H "Origin: http://127.0.0.1:43210" \
  -H "Content-Type: application/json" \
  -d @skills/videoflow/examples/save-plan-request.json
```

注意：`/api/save/plan` 仅接受 `workspaceId` 和 `items` 两个键；**不要**把 `message` 或 `requestId` 传给 `/api/save/plan`。响应体本身即为 `plan`（含 `planHash`）。

## 4. 提交计划快照（`--plan`）

将计划文件写为恰好包含 `requestId`、`message`、`planHash`、`plan` 四个键的 JSON（参考 `examples/save-commit-request.json`），然后执行：

```bash
vf save --repo <repo-dir> --plan ./save-commit-request.json --json
```

或通过 HTTP（同源）：

```bash
curl -sS -X POST "http://127.0.0.1:43210/api/save/commit" \
  -H "Origin: http://127.0.0.1:43210" \
  -H "Content-Type: application/json" \
  -d @./save-commit-request.json
```

查询提交状态（仅适用于 `--plan`）：

```bash
curl -s "http://127.0.0.1:43210/api/save/status?requestId=<uuid>"
# 状态值：committed | not_committed | unknown
```

## 5. 试剪导出并保存（`--paths`）

完成 OpenMontage 编辑与导出后，仅保存本轮改动路径：

```bash
vf save --repo <repo-dir> --paths <path1> <path2> --message "cut: <summary>" --json
```

注意：`--paths` 模式**不**提供 `/api/save/status` 状态查询。

## 6. 原生发布标签（仅在用户明确批准后）

```bash
git -C <repo-dir> check-ref-format "refs/tags/V6"
git -C <repo-dir> tag -a "V6" "<approved-full-sha>" -F ./tag-msg.txt
git -C <repo-dir> cat-file -t "refs/tags/V6"   # 必须输出 tag
git -C <repo-dir> rev-parse "V6^{commit}"      # 必须等于 <approved-full-sha>
```
