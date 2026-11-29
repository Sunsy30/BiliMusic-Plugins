# BiliMusic 插件收录

在 [BiliMusic 插件市场](https://bilimusic.cn/plugins) 浏览已发布插件。从应用的「设置 → 插件」安装和评分。

## 投稿

1. Fork 此仓库并创建分支。首次投稿用自己的命名空间添加 `plugins/authors/<作者>.json`。
2. 参考 [灯笼橙](plugins/packages/bilimusic-examples.lantern/)。添加 `plugins/packages/<作者>.<插件>/plugin.json` 和对应版本的 JSON 声明。已发布版本的包内容保持原样，更新用新的版本文件。
3. 用 Node.js 22 或更新版本运行 `node scripts/plugins/catalog.mjs validate` 和 `node --test scripts/tests/test_plugin_catalog.mjs`。本地预览与安装测试见 [BiliMusic 插件开发指南](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/PLUGINS.md)。
4. 开 PR，说明作者命名空间、支持平台和验证结果。GitHub Actions 自动校验目录和插件声明，维护者核对作者归属、图片使用权和变更内容。

社区投稿支持声明式主题。原生接口、脚本和推荐源由应用宿主管理。

## 发布

维护者从已审核的提交生成、签名及校验完整目录。官网和 Gitee 镜像使用同一份签名产物，客户端使用 [公开验证密钥](registry-public-key.pem) 验证。发布步骤见 [维护指南](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/PLUGINS.md#维护与发布)。

- [官网目录](https://bilimusic.cn/plugin-registry/)
- [Gitee 镜像](https://gitee.com/yoaker/BiliMusic-Plugins)
