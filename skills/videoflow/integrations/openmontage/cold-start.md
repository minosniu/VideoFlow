# OpenMontage Cold-Start Workflow

本参考文档面向制作 Agent，说明如何在空仓库冷启动场景下配合 OpenMontage 纪录片管线完成 `S0 → S5` 全链路操作。

## 1. 依赖预检

开始任何制作步骤前确认：

- `$OPENMONTAGE_DIR` 已配置，且原生 `$OPENMONTAGE_DIR/schemas/artifacts/*.schema.json` 可读（禁止在项目仓库或 VideoFlow 仓库创建 `schemas/` 副本）。
- `git`、`git-lfs`、`node`、`ffmpeg`、`ffprobe` 与 `vf` 均可用。
- 当前工作区为 `local_directory` + `in_place` 模式。
- 冷启动初始化优先使用 `vf init --repo <project-dir> --multica --dry-run` 预览后再执行 `vf init --repo <project-dir> --multica`（`vf init` 不会执行 `git add`、提交或迁移历史）；手动方式见 [multica/setup.md](../multica/setup.md) §2.1。

## 2. K1 / K2 试剪提交流程

- **参数规则**：所有 `vf save` 必须传 `--repo .`；`--paths` 不得带尾斜杠；`--expect-head`、`--sha` 使用完整 40/64 位十六进制 SHA。
- **K1（首次提交，unborn HEAD）**：
  ```bash
  vf save --repo . --paths .gitattributes .gitignore .multica/environments.toml artifacts assets renders/output.mp4 checkpoint_*.json -m "feat: V1 documentary cut (clinical style A)" --json
  # 仅在导演明确批准后（见 [prompt-routing.md](prompt-routing.md) P3）：
  vf release --repo . --sha <K1> --tag V1 -m "V1 release" --json
  ```
- **K2（防漂移提交）**：
  ```bash
  vf save --repo . --paths artifacts assets renders/output.mp4 checkpoint_*.json --expect-head <K1> --expect-ref refs/heads/main -m "feat: V2 documentary cut (warm rehab style B)" --json
  # 仅在导演明确批准后（见 [prompt-routing.md](prompt-routing.md) P4-confirm）：
  vf release --repo . --sha <K2> --tag V2 -m "V2 release" --json
  ```
- 每次提交后转码生成 720p H.264 代理视频 `renders/proxy-*.mp4`（不入库），并在 Issue 回复代理视频附件与不含令牌的深链接 `<preview-url>/?sha=<fullSha>&filter=all`。

## 3. K3 清单读取与 LFS OID 核验

导演在 GUI 购物车跨提交选材并点击 **Save** 后，GUI 调用 `POST /api/save/plan` 与 `POST /api/save/commit` 生成选材提交 `K3`。

- `.videoflow/sources.json`（version 1）包含 `version: 1` 与 `items[]`，每条记录含 `sourceSha`、`sourcePath`、`oid`、`target`、`kind`、`size`（可选 `sourceTag`）。
- 每次 GUI 选材保存会以 `--no-filters` 写入当轮变更条目；后续提交（如 `K4`）若未改动 `.videoflow/sources.json`，则保留 `K3` 的清单 blob，历史轮次由发布关系图按提交历史回溯。
- 通过 `GET /api/show?sha=<K3>` 与本地 LFS 指针核验每个 `target` 的 OID 与清单一致。

## 4. S4 回灌合成步骤（1–7）

1. 核验 `HEAD === K3` 且 `git status` 干净；读取 `.videoflow/sources.json` 并核验各 `target` 的 LFS OID。
2. 不修改、不重命名、不删除清单中的 `target` 文件；仅更新 `artifacts/asset_manifest.json`、`artifacts/edit_decisions.json` 与 `artifacts/subtitles.srt`，并用原生 `$OPENMONTAGE_DIR/schemas/` 校验 JSON。
3. 在 `edit` 人工审批闸门向已授权导演汇报替换镜头与入出点；**仅在收到明确放行指令后**才合成 `renders/output.mp4` 并使用 `ffprobe` 与时间轴双重核验（若收到修改意见，先修订并重新等待确认，不得自动放行）。
4. 执行 `vf save --repo . --paths artifacts renders/output.mp4 checkpoint_edit.json checkpoint_compose.json --expect-head <K3> --expect-ref refs/heads/main -m "feat: V3 hybrid cut" --json` 保存 `K4`。
5. 转码生成 720p 代理视频 `renders/proxy-k4.mp4`（不入库），在 Issue 回复代理视频附件与 `<preview-url>/?sha=<K4>&filter=all`。
6. 导演批准后调用 `GET /api/release/preview?sha=<K4>` 核验。
7. 执行 `vf release --repo . --sha <K4> --tag V3 -m "V3 release" --json`。

## 5. 四条强制约束

1. **禁止绕过保存计划手工提取历史文件**：不得执行 `git checkout <sha> -- <file>` 或手动复制历史文件。
2. **禁止修改 `target` 路径**：回灌合成阶段不得删除、覆写或重命名 `.videoflow/sources.json` 中的 `target` 文件。
3. **禁止将代理视频或密钥入库**：不得将 `renders/proxy-*.mp4`、临时缓存或密钥文件传入 `vf save --paths`。
4. **禁止在深链接中携带令牌**：深链接固定为 `<preview-url>/?sha=<fullSha>&filter=all`，严禁附带 `VF_ACCESS_TOKEN`。
