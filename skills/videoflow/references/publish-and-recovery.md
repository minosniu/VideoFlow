# Publish & Recovery (v0.5.10 §7)

本文件直接依据 `docs/specs/v0.5.10.md` §7 定义发布语义，不依赖任何缺失的外部历史文档。

## 发布定义

- 发布 = 对用户明确批准的**试剪提交**创建**本地附注标签（annotated tag）**。
- 不创建额外提交。
- 不执行 `git push` 或任何远程上传。
- 严禁使用 `git tag -f` 覆盖已有标签。

## 六个关键节点记录模板（§7.1）

所有媒体校验均须同时核对 **LFS 指针** 与 **真实媒体字节 SHA-256**。

1. **预检（Preflight）**
   - 仓库路径 / 分支 / `HEAD` / `vf` 版本 / `git-lfs` 状态 / OpenMontage 路径 / 复用的 `vf serve` URL
2. **检索（Lookup）**
   - 命中的提交 SHA / 路径 / OID / 实际字节 SHA-256 / 去重与同名编号说明
3. **计划（Plan）**
   - `workspaceId` / `planHash` / `items[]`（源提交、源路径、OID、目标路径、action）/ 阻断项检查结果
4. **提交（Commit）**
   - `requestId` / 新 `HEAD` SHA / `save/status` 结果（仅 `--plan`）
5. **试剪（Cut）**
   - 导出路径 / 时间轴与成片双重校验结果 / `vf save --paths` 提交 SHA / 附件交付记录（不使用 `127.0.0.1` 链接）
6. **发布（Publish）**
   - 用户批准原文 / 批准提交 SHA / 标签名 / `git tag -a` 附注字段 / `cat-file -t` 与 `rev-parse` 回读结果

## 批准核对（§7.2）与标签步骤（§7.3）

1. 确认用户指令明确指定了**试剪提交**与**版本号**（例如“批准试剪 2 发布为 V6”）。
2. 执行 `git check-ref-format refs/tags/<V>` 验证标签名合法。
3. 确认 `refs/tags/<V>` 尚不存在；若已存在则立即停止并汇报。
4. 编写标签附注文件（包含版本号、批准提交 SHA、批准人/时间、试剪摘要、关键素材 OID/SHA-256）。
5. 执行 `git tag -a <V> <approved-full-sha> -F <msg-file>`（无 `-f`）。
6. 回读验证：`git cat-file -t refs/tags/<V>` 输出 `tag`，且 `git rev-parse <V>^{commit}` 等于批准提交 SHA。

## 异常处理表（§7.4）

| 异常场景 | 处理方式 | 是否可自动重试 |
|---|---|---|
| 对象缺失或 OID 不一致 | 立即停止，汇报缺失路径/SHA/OID，禁止用工作区同名文件替代 | 否 |
| `BASE_CHANGED` / `HEAD` 已移动 | 重新预检并重新生成计划，提示用户确认 | 否（需重算计划） |
| `PLAN_CHANGED` / `planHash` 不匹配 | 丢弃旧计划，重新调用 `/api/save/plan` | 否 |
| `TARGET_STAGED` / `TARGET_IGNORED` / 锁冲突 | 停止写入，汇报冲突路径与原因 | 否 |
| `--plan` 提交超时或连接中断 | 调用 `GET /api/save/status?requestId=<uuid>` 核对（`committed` / `not_committed` / `unknown`） | 仅 `not_committed` 可用同 `requestId` 重试 |
| `--paths` 提交超时或连接中断 | **不**调用 `/api/save/status`；检查 `git log -1` 与工作区状态后汇报 | 否 |
| 标签已存在或 `check-ref-format` 失败 | 停止，严禁 `-f` 强制覆盖，请用户确认新版本号 | 否 |
