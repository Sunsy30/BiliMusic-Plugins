# BiliMusic 插件收录

在 [BiliMusic 插件市场](https://bilimusic.cn/plugins) 浏览插件，在应用「设置 → 插件」安装和管理。这里收录作者信息、市场资料和 Release 资产引用，维护者将审核通过的包签入 v4 目录并同步官网与 Gitee。

## 开发和投稿

1. 使用 Node.js 22+，按[投稿指南](SUBMITTING.md)安装工具并打包。`esbuild` 支持 TypeScript、TSX、JSX 和 npm 依赖。
2. 在插件源码仓库发布 GitHub Release，上传公开的 `.bmplugin` 资产。用已登录的 GitHub CLI 向收录仓发起纯 JSON 元数据 PR。

   ```sh
   npx @bilimusic/plugin-tools publish . --release-url https://github.com/owner/repo/releases/download/v1.0.0/plugin.bmplugin
   ```

3. 收录仓 CI 校验资产和历史，更新 PR 体检报告及分级标签。`new-plugin` 和 `permission-escalation` 需要人工审阅。`routine-update` 可以快速审阅。
4. 补齐源码提交、依赖锁、权限用途和已验证平台。维护者按审查结果核对构建和包摘要。

作者 ID 是插件命名空间。作者和插件可填写维护者，插件可附源码仓库和独立反馈页。受控组织归属由维护者在白名单配置中管理。已发布的版本记录和包摘要保持固定。

## 发布

维护者在独立签发环境运行 `build-desktop-v4` 和 `verify-desktop-v4`。已有目录需提供上一版并递增修订号。兼容 0.5.0 的 v4 签名载荷沿用原字段，官网索引提供归属和托管信息。发布、续签和紧急撤回见 [BiliMusic 维护文档](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/PLUGINS.md#维护与发布)。

- [官网 v4 索引](https://bilimusic.cn/plugin-registry/index-v4.json)
- [官网 v4 签名目录](https://bilimusic.cn/plugin-registry/catalog-v4.json)
- [Gitee 发布镜像](https://gitee.com/yoaker/BiliMusic-Plugins)
