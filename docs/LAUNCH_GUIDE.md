# Daily Ledger for Orca 开源发布与 Orca 社区插件市场维护指南

[![Orca Plugin](https://img.shields.io/badge/Orca-Plugin_v0.3.1-0ea5e9?style=flat-square)](https://github.com/Drumondxia/orca-daily-ledger)

本指南面向项目维护者，完整梳理将 `Daily Ledger for Orca`（仓库 `orca-daily-ledger`）发布至 GitHub 公开仓库并接入 **Orca 官方社区插件市场** 的标准校验、版本迭代与防踩坑规范。

> [!CAUTION]
> **发布前必读——两条不可逆防踩坑红线（基于 `stablyai/orca-community-plugins` 官方规范）**
>
> 1. **`releases.lock.json` 是不可变追加账本**：同一版本号（例如 `0.3.0`）首次被 Orca 社区插件目录收录后即永久锁定；**严禁删除、重打或强制移动已收录的 Git Tag（如 `git tag -f v0.3.0`）**，否则官方校验会直接拒绝收录！后续任何代码、文案或图片修复，**必须递增版本号**（例如修改 `orca-plugin.json` 的 `version` 为 `0.3.1` 后打新 Tag `v0.3.1`）。
> 2. **删仓重建会被永久拒绝**：一旦公开仓库进入官方收录账本，如果删除该仓库后再用相同名称重建，官方账本会将其判定为仓库身份变更并**永久拒绝收录**！因此务必在本地彻底完成隐私自检、单测与 `orca plugin release-entry .` 全绿校验后，再执行首次公开推送并添加 `orca-plugin` Topic。

---

## 步骤 0：推送前的本地只读终检

在执行任何 `git push` 或发版操作前，先在仓库根目录完成全部只读校验：

```bash
orca plugin validate .
orca plugin check .
orca plugin test .
orca plugin release-entry .
orca plugin inspect . --json
```

确认以上 5 条命令全部通过、`git status` 为干净状态，并且提交历史与文档、测试夹具中不包含任何个人敏感信息或本机绝对路径。

> [!TIP]
> **首次公开仓库最佳实践**：如本地原型期包含大量临时实验提交，建议在首次推送前整理提交历史（例如使用 `git checkout --orphan` 创建干净初始提交）并确认提交者邮箱已配置为 GitHub noreply 地址。

---

## 步骤 1：在 GitHub 创建公开仓库并推送

1. 在 GitHub 创建公开仓库：
   - **Repository name**：`orca-daily-ledger`（或你的 Fork 仓库名）
   - **Visibility**：`Public`（Orca 社区市场仅收录公开仓库）
   - **Initialize this repository**：**全部不要勾选**（仓库内已包含完整的 `README.md`、`README.en.md`、`.gitignore` 与 `LICENSE`）
   - **Description（建议）**：`Daily decision, task progress, one-click deliverable & Google Calendar ledger plugin for Orca (每日决策战报)`
2. 关联远程仓库并推送 `main` 分支：

```bash
git remote add origin https://github.com/<your-username>/orca-daily-ledger.git
git push -u origin main
```

3. 推送后，在 GitHub 仓库页面检查：
   - `README.md` 与 `README.en.md` 中 4 张 `docs/assets/*.png` 展示图均清晰加载；
   - `LICENSE` 已被 GitHub 自动识别为 `MIT license`；
   - 点击语言切换链接确认中英文互跳正常。

---

## 步骤 2：打版本标签并发布 GitHub Release

1. 在已校验通过的 `main` 提交上创建附注标签（Annotated Tag）并推送：

```bash
git tag -a v0.3.1 -m "Release v0.3.1 — Daily Ledger for Orca"
git push origin v0.3.1
```

2. 前往 GitHub 仓库 → **Releases** → **Draft a new release**（或使用 `gh release create`）：
   - **Choose a tag**：选择 `v0.3.1`
   - **Release title**：`v0.3.1 — Daily Ledger for Orca (每日决策战报)`
   - **Description**：简明列出核心特性（推进中进度条 + ETA、一键直达成果与安全白名单抽屉、本地零 Token 智能 Deadline/难易度评估、满意度闭环、Google 日历二次确认幂等推送、严格只读架构）并附安装命令与 `contentHash` 校验信息。
   - 点击 **Publish release**。

---

## 步骤 3：接入 Orca 官方社区插件市场

根据 Orca 官方社区插件市场规范（`stablyai/orca-community-plugins` / [onorca.dev/plugins/add](https://onorca.dev/plugins/add/)）：

1. 打开 GitHub 仓库首页右侧 **About** 栏（齿轮图标）或使用 `gh repo edit`：
   - **Topics**：添加核心收录标签 **`orca-plugin`**（必填！官方社区目录会定期发现带有 `orca-plugin` Topic 的公开 GitHub 仓库）。
   - 可顺带添加辅助发现标签：`orca`、`ai-agents`、`productivity`、`kanban`、`google-calendar`。
2. 确认仓库满足官方收录的全部前提条件：
   - 仓库为 **Public**，默认分支根目录包含合法的 `orca-plugin.json`；
   - 插件 `id` 不以 `orca-` 开头、`name` 及其英文段均不以 `Orca` 开头（如 `每日决策战报 · Daily Ledger for Orca`，避免触发社区目录 `reserved-name` 拦截）；
   - `orca plugin validate .`、`orca plugin check .`、`orca plugin release-entry .` 全绿通过；
   - 存在与 `orca-plugin.json` 中 `version` 对应的 Git Tag（`v0.3.1`）与公开 Release；
   - 插件包总大小与文件数量均远低于官方限制。
3. 收录生效后，用户即可在 Orca 插件市场直接搜索 **「每日决策战报」** 或 **「Daily Ledger」** 一键安装，或执行：

```bash
orca plugin install Drumondxia/orca-daily-ledger
```

---

## 步骤 4：后续版本迭代规范（以 `v0.3.2` 为例）

牢记 **`releases.lock.json` 不可变追加原则**，每次发布修复或新特性时严格按以下顺序操作：

1. 修改代码、单测与文档；
2. 递增 `orca-plugin.json` 中的 `"version"`（例如 `"0.3.1"` → `"0.3.2"`）；
3. 本地跑通全套校验并提交：
   ```bash
   orca plugin validate .
   orca plugin check .
   orca plugin test .
   git commit -am "release: bump version to v0.3.2"
   orca plugin release-entry .
   ```
4. 推送 `main` 分支并打**新的递增版本 Tag**（绝不覆写旧 Tag）：
   ```bash
   git push origin main
   git tag -a v0.3.2 -m "Release v0.3.2 — Daily Ledger for Orca"
   git push origin v0.3.2
   ```
5. 在 GitHub 发布对应的 `v0.3.2` Release。

---

## 附：开源仓库维护与展示建议

- **社交预览图（Social Preview）**：可在 GitHub 仓库 **Settings → General → Social preview** 上传展示图，分享链接时自动呈现清晰的卡片预览。
- **变更记录同步**：每次发版同步更新 `README.md`、`README.en.md` 中的版本号徽章、Roadmap 状态与 GitHub Release Notes。
