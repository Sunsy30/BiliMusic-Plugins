# BiliMusic 插件收录

在 [BiliMusic 插件市场](https://bilimusic.cn/plugins) 浏览已发布插件。从应用的「设置 → 插件」安装和评分。

## 投稿

1. Fork 此仓库并创建分支。首次投稿用自己的命名空间添加 `plugins/authors/<作者>.json`。
2. 参考 [灯笼橙](plugins/packages/bilimusic-examples.lantern/)。添加 `plugins/packages/<作者>.<插件>/plugin.json` 和对应版本的 JSON 声明。已发布版本的包内容保持原样，更新用新的版本文件。
3. 用 Node.js 22 或更新版本运行 `node scripts/plugins/catalog.mjs validate` 和 `node --test scripts/tests/test_plugin_catalog.mjs`。
4. 开 PR，说明作者命名空间、支持平台和验证结果。GitHub Actions 自动校验目录和插件声明，维护者核对作者归属、图片使用权和变更内容。

社区投稿支持声明式主题。主题包由 [JSON Schema](plugins/plugin.schema.json) 校验，最小声明见灯笼橙示例。填写 `contribution.kind` 为 `theme`，`tokens.accent` 为六位十六进制颜色。市场描述和更新说明放在同目录的 `plugin.json`。作者主页使用 HTTPS，可选图片放在 `plugins/assets/<插件 ID>/`，支持 PNG、JPEG 和 WebP，每张最大 3 MiB。原生接口、脚本和推荐源由应用宿主管理。

## 发布

维护者从已审核的提交生成、签名及校验完整目录。官网和 Gitee 镜像使用同一份签名产物，客户端使用 [公开验证密钥](registry-public-key.pem) 验证。发布环境执行 `node scripts/plugins/catalog.mjs build`，通过 `--private-key` 指向受保护的生产密钥，并设置 `--output`、`--revision` 与 `--expires`。首版指定 `--first-release`，后续指定 `--previous` 并递增目录序号。用 `verify --directory` 校验产物后先同步 Gitee，验证镜像可读再切换官网，最后用 `verify --url` 分别校验两个来源。

- [官网签名目录](https://bilimusic.cn/plugin-registry/catalog.json)
- [Gitee 镜像](https://gitee.com/yoaker/BiliMusic-Plugins)
