# Publish and Recovery (v0.5.18)

## 主路径：预览 → `vf release`

1. 只读预览目标提交的发布变更与本地 LFS 对象完整性：
   - GUI 打开「发布版本」弹窗，或调用 `GET /api/release/preview?sha=<fullSha>`。
2. 确认用户已明确批准该试剪提交后，执行：
   ```bash
   vf release --repo <dir> --sha <fullSha> --tag <tag> -m "<message>" --json
   ```
   - 退出码：`0` 成功；`4` 参数非法；`30` 冲突（如 `TAG_EXISTS`）；`27` 锁冲突；`1` 失败。
   - 若执行中发生 Ctrl-C，先用 `git rev-parse --verify refs/tags/<tag>` 核验是否已创建，再决定是否重试。
3. 兜底路径：仅当 `vf release` 不可用时，使用原生 `git tag -a <tag> <fullSha> -F <msg-file>`（禁止 `-f`，禁止 `git push`）。

## `SOURCE_PIN_FAILED` 恢复

`vf save --plan` 若在 pinning 未打标来源提交时失败，会返回 `warning: "SOURCE_PIN_FAILED"` 并在 `hint` 中给出补救命令（不中断 manifest/index 同步和 apply 记录清理）：

```bash
git update-ref refs/videoflow/sources/<sha> <sha>
```

## 写锁异常处理

v0.5.18 的写锁文件包含 `${pid}\n${ownerId}\n`。若遇到空文件、旧格式（仅 pid）或残留 `.reap` 锁文件，报错会包含锁文件路径。确认无其他任务运行后，按提示路径手动清理。
