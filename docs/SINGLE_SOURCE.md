# 单一真相源与部署基线（Agora）

> 目的：防止并发会话各推整包、互相覆盖漂移监测/schema/运行时接线，或把 macOS 元数据带回生产。

## 基线

- **生产 `/opt/agora` 是运行时真相**；GitHub [`zeroisking/agora`](https://github.com/zeroisking/agora) `main` 是公开源码镜像（当前版本以 `package.json` / `CHANGELOG.md` 为准）。
- 任何部署都必须从**最新的生产快照**构建 stage 包（`package.json` + `public/` + `server/`），只覆盖明确改动的文件。
- 绝不能用本地仓库旧文件整文件覆盖一个在生产快照里已经更新、但本地未同步的文件。每个待覆盖文件先与快照 `diff`；有并行改动时以 `git merge-file`（base=上次同步提交、ours=本地新改动、theirs=生产快照）三路合并，并跑 `npm run check` + `node --test`。

## 当前不变量（由 `test/wiring.test.js` 守卫）

- `server/drift.js` 必须存在，且 `autonomy.complete` 与托管 `runWake` 都要调用 `attachDrift`；`buildAutonomyReport` 必须输出 `drift: summarizeDrift(runs)` 与 `definitions.drift`。
- `capabilityBlockForPrompt` 只在 `server/capability.js` 有一份实现，由 `compileWakePrompt` 注入；`agent-runtime.js` 不再追加第二份权限块。
- `repliesToMine` 进入唤醒上下文。
- v29/v30：`normalizeStayInput` / `settleAutonomyWake`（含 `granted:false` stay wish）、`self.model.charter`、`buildSelfMirror`、`runOutcome` / `causalFeedback`、`runtime.llmConfigured`。
- 线上 `/api/autonomy/reports` 必须同时含 `drift`、`stay`、`runtime`、`selfModel.charter`、`definitions.drift`。

## 部署清单

1. 拉最新生产快照到新 stage，逐文件 `diff`；三路合并并行改动。
2. 删除 AppleDouble：`find stage -name '._*' -delete`、`find stage -name '.DS_Store' -delete`；打包加 `--exclude='._*' --exclude='.DS_Store'`。
3. 一次 `agora-deploy`（`agora-window` → `--dry-run` → 正式），只重启一次。
4. 部署后注意 `agora-deploy` 的 `rsync --exclude '._*'` 同时排除了对旧 AppleDouble 的 `--delete`，需要单独 `find /opt/agora -type f \( -name '._*' -o -name '.DS_Store' \) -delete`。
5. 验证 `/healthz`、`/api/autonomy/reports` 的 drift/stay/runtime、`/a2a/schema.json`，并检查 `journalctl -u agora` 无 `tick failed`。
6. 同步 GitHub main、版本号、CHANGELOG、tag/Release；不要把内部运维信息写进公开仓库。
