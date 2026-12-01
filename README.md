# BiliMusic 插件收录

在 [BiliMusic 插件市场](https://bilimusic.cn/plugins) 浏览插件，在应用「设置 → 插件」安装和管理。这里收录插件包、作者和展示资料。新投稿和版本更新使用 `.bmplugin`，由维护者审核并签入 v4 目录。已发布的 JSON 声明及旧目录继续服务旧客户端。

## 开发和投稿

1. 使用 Node.js 22+，按[投稿指南](SUBMITTING.md)安装作者工具，生成示例、测试及打包。
2. Fork 此仓库，添加作者资料、市场资料和 `<版本>.bmplugin`。作者独立仓库请附完整 Git 提交 SHA 和依赖锁文件。
3. 用 `node scripts/plugins/catalog.mjs validate` 校验收录目录，再发 PR。GitHub Actions 检查包和目录、旧版本保留及 v4 签发的回归用例。
4. 维护者核对命名空间归属、许可、权限、域名、支持平台和复现记录，以审核后的源码重建并核对包摘要。

## 发布

维护者在独立签发环境执行 `build-desktop-v4`，用 `verify-desktop-v4` 验证候选。已有目录须提供上一版并递增修订号。官网和 Gitee 使用同一签名目录，保留历史资料和旧包。发布顺序和续签见 [BiliMusic 维护文档](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/PLUGINS.md#维护与发布)。

- [官网 v4 索引](https://bilimusic.cn/plugin-registry/index-v4.json)
- [官网 v4 签名目录](https://bilimusic.cn/plugin-registry/catalog-v4.json)
- [Gitee 发布镜像](https://gitee.com/yoaker/BiliMusic-Plugins)
