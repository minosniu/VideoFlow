# Multica Setup (v0.5.10)

在 Multica Agent 环境中启用本 Skill 的前提条件：

1. **Skill 安装**：将 `skills/videoflow/` 注册到目标 Agent。
2. **项目路径**：Agent 可访问目标 Git/LFS 视频项目目录。
3. **工具链**：
   - `node` >= 22.13.0
   - `vf`（已执行 `npm run build`，可通过 `node dist/cli.js` 或全局 `vf` 调用）
   - `git` 与 `git-lfs`
   - OpenMontage（执行试剪与导出时必需）
4. **明确说明**：不恢复旧版 Multica adapter；Agent 直接通过本 Skill 调用 `vf serve`、`vf save` 与原生 `git tag -a`。
