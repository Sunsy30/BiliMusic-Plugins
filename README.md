# BiliMusic 插件收录

在 [BiliMusic 插件市场](https://bilimusic.cn/plugins) 浏览插件，在应用「设置 → 插件」安装和管理。这里收录作者信息、市场资料和 Release 资产引用，审核合入后，工作流签发 v4 目录并同步官网与 Gitee。

## 开发和投稿

1. 使用 Node.js 22+，按[投稿指南](SUBMITTING.md)安装工具并打包。`esbuild` 支持 TypeScript、TSX、JSX 和 npm 依赖。
2. 在插件源码仓库发布 GitHub Release，上传公开的 `.bmplugin` 资产。用已登录的 GitHub CLI 向收录仓发起纯 JSON 元数据 PR。

   ```sh
   npx @bilimusic/plugin-tools publish . --release-url https://github.com/owner/repo/releases/download/v1.0.0/plugin.bmplugin
   ```

3. 收录仓 CI 校验资产和历史，并在 PR 报告中展示风险等级、权限变化、SDK 方法、外部域名和冒烟结果。
4. 补齐源码提交、依赖锁、权限用途和已验证平台。维护者按审查结果核对构建和包摘要。

作者 ID 是插件命名空间。作者和插件可填写维护者，插件可附源码仓库和独立反馈页。受控组织归属由维护者在白名单配置中管理。已发布的版本记录和包摘要保持固定。

## 安全审核

- **🟢 L0** 允许自动合并。每个受影响插件须新增纯色声明主题版本，使用公开源码仓库、零权限、空入口、无依赖。归档只允许清单、纯色主题 JSON、PNG/JPEG/WebP 和允许列表中的纯文本文档。已有作者须提前在作者资料登记投稿人的 GitHub 登录名，新作者在首次投稿时登记自己的登录名。
- **🟡 L1** 由维护者快审，例如权限不扩大的本地只读可执行版本更新、仅改元数据的主题更新。
- **🔴 L2** 由维护者精审，例如敏感权限或提权、缺少可验证的公开源码，以及 AST、反混淆或隔离冒烟发现的问题。结构或历史校验失败会阻断检查。仓库公开性目前通过 GitHub API 核验。

PR 扫描从受信任的 `main` 基线读取脚本和依赖锁。PR 只作为 Git 数据读取，插件入口仅在无凭据、无网络的独立受限进程中用模拟 SDK 冒烟。冒烟运行需要 GitHub Actions 的 Linux bubblewrap 或本机 macOS 沙箱。合并任务在审核成功后取得写权限，核对 PR 与基线并使用 merge commit 保留原作者提交。

## 发布

`main` 上的 `plugins/**` 更新触发全量构建，L0 自动合并后显式派发同一发布工作流。签发使用 `plugin-catalog-production` 环境中的日常密钥、公开的恢复公钥和已签名授权。恢复私钥始终保留在离线本机。签发对现有官网与 Gitee 目录独立验签，从线上修订号加一，保持历史包摘要及生效的吊销。已签发的历史包使用验签后的镜像字节，新版本从 Release 取回。主仓维护的官方内置插件即使在收录仓只有旧版声明，也会保留其已签发的 v4 版本。

官网通过暂存目录和 `current` 软链原子替换，Gitee 一次提交切换 `main`。两端分别以 HTTPS 复核签名目录。跨站点切换存在短暂先后顺序，失败时恢复官网指针并条件式回滚 Gitee 提交。每 12 小时检查剩余有效期，有需要时续签。手动派发可用 `revoke` 填写 `插件ID@版本`。正式操作使用 `dry_run=false`。

默认手动派发使用 `dry_run=true`，在云端构建、签名和验签候选目录，只读检查 SSH 和 Gitee，并上传 `plugin-catalog-summary`。此模式不暂存、切换或推送任何线上目录。

- [官网 v4 索引](https://bilimusic.cn/plugin-registry/index-v4.json)
- [官网 v4 签名目录](https://bilimusic.cn/plugin-registry/catalog-v4.json)
- [Gitee 发布镜像](https://gitee.com/yoaker/BiliMusic-Plugins)
