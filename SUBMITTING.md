# 投稿可执行插件

## 安装作者工具

npm 上有相应版本后，运行 `npm install --global @bilimusic/plugin-tools`。SDK 可以用 `npm install @bilimusic/plugin-sdk` 装进自己的项目，CLI 示例已附带 SDK。

如果 [GitHub Releases](https://github.com/licpp/BiliMusic-Desktop/releases) 提供工具附件，同时下载同版本的 SDK 与 Tools tarball。例如：

```sh
npm install --global ./bilimusic-plugin-sdk-1.0.0.tgz ./bilimusic-plugin-tools-1.0.0.tgz
```

也可以在 BiliMusic 源码中运行 `node /path/to/BiliMusic-Desktop/packages/plugin-tools/cli.mjs`，后接下面的命令和项目路径。

```sh
bilimusic-plugin init my-example --id your-name.chapter-editor
cd my-example
npm install
bilimusic-plugin test
bilimusic-plugin validate
bilimusic-plugin build
bilimusic-plugin dev
```

`dev` 启动回环目录并输出可复制的宿主启动命令。在已安装依赖的 BiliMusic 宿主源码根目录运行，使用独立的桌面应用标识、临时公钥和目录地址。平台须在清单声明，支持的值为 `macos`、`windows`、`linux`、`ios`、`android`、`car` 和 `harmony`。引擎要求见[插件开发者指南](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/DEVELOPER.md)。

## 准备 PR

- 首次投稿添加 `plugins/authors/<作者>.json`，填写 `id`、`name`、`description` 和可选 HTTPS `homepage`。插件 ID 使用 `<作者>.<插件>`。
- 将 `<版本>.bmplugin` 放进 `plugins/packages/<插件 ID>/`。在同目录的 `plugin.json` 中填写名称、简介、作者、分类、关键词和 `releases`。版本记录使用 `format: "bmplugin/1"`，与内部 `manifest.json` 对齐 `version`、`hostApiVersion`、`minAppVersion`、`platforms`、`permissions`，及已有的 `dependencies`、`minWebView`。另填 `changelog`。更新时递增版本并保留旧包和旧记录。
- 可选的市场图标和截图放在 `plugins/assets/<插件 ID>/`，使用可分发的 PNG、JPEG 或 WebP，每张最大 3 MiB。主题在 `.bmplugin` 中提供主题描述和资源。
- 在 PR 写明源码提交 SHA、构建方式、依赖锁文件、包 SHA-256、已验证的平台与权限用途。网络访问须声明具体域名，第三方账号路由需要维护者审核。插件播放使用 B 站来源。
- 提交前运行 `node scripts/plugins/catalog.mjs validate` 和 `node --test scripts/tests/test_plugin_catalog.mjs`。仓库的校验器同步自 BiliMusic 的 `scripts/plugins` 和公开契约。签名由维护者在独立环境操作。

[SDK 契约](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/SDK.md) · [包和目录格式](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/PACKAGE.md)
