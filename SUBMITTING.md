# 投稿可执行插件

## 安装作者工具

运行 `npm install --global @bilimusic/plugin-tools`。SDK 可以用 `npm install @bilimusic/plugin-sdk` 装进自己的项目，CLI 示例已附带 SDK。

如果 [GitHub Releases](https://github.com/licpp/BiliMusic-Desktop/releases) 提供工具附件，下载对应的 SDK 与 Tools tarball。例如：

```sh
npm install --global ./bilimusic-plugin-sdk-1.0.0.tgz ./bilimusic-plugin-tools-1.1.0.tgz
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

## 校验器与权限表

本仓库的发布校验与宿主共用同一份权限定义：

- 来源：`licpp/BiliMusic-Desktop` 的 `packages/plugin-sdk/permissions.json`（生成 `packages/plugin-sdk/permissions.mjs`）与 `scripts/plugins/schema.mjs`；
- 副本：`scripts/plugins/lib/permissions.mjs`，逐字复制生成物，`scripts/plugins/schema.mjs` 从它读取权限名、引入版本与上限；
- 记录：`scripts/plugins/lib/permissions.meta.json` 保存宿主提交、SDK 版本和副本的 sha256；
- 刷新：在宿主仓库运行 `npm run plugins:permissions`，复制新的 `permissions.mjs` 与 `schema.mjs`，更新 meta 里的 `commit`、`sdkVersion` 和 `sha256`，再执行 `node --test scripts/tests/*.mjs`。

测试会拒绝与 meta 记录不一致的副本，避免两仓校验规则悄悄漂移。

## 准备 PR

- 上传 `.bmplugin` 到 GitHub Release，再执行 `npx @bilimusic/plugin-tools publish . --release-url <资产HTTPS地址>`。工具检查本机测试、两次确定性构建、远端包和现有版本，提交纯 JSON 元数据。使用 `--dry-run` 离线预览。
- 首次投稿使用 `<作者>.<插件>` ID，并添加 `plugins/authors/<作者>.json`。作者维护者采用 `{name, github?, url?}`。受控组织由维护者配置，投稿 PR 不能修改白名单。
- `plugins/packages/<插件 ID>/plugin.json` 保存市场资料和版本记录。可填写 GitHub 仓库或其他 HTTPS 源码地址 `repository`、反馈页 `supportUrl` 和插件级 `maintainers`。新增版本的记录附 `releaseUrl`、`sha256` 与 `size`，并与包内清单对齐。更新时追加版本，保留历史记录。
- 可选的市场图标和截图放在 `plugins/assets/<插件 ID>/`，使用可分发的 PNG、JPEG 或 WebP，每张最大 3 MiB。主题随包提供主题描述和资源。
- 在 PR 写明源码提交 SHA、构建方式、依赖锁、已验证平台和权限用途。网络访问须声明具体域名，第三方账号路由需要维护者审核。插件播放使用 B 站来源。

CI 在 PR 更新时报告 L0、L1 或 L2、权限差异、源码检测和沙箱结果。满足条件的 L0 纯声明主题可以自动合并。已有作者须提前在作者记录登记其 GitHub 登录名，新作者在投稿时登记自己的登录名。其他分级见 [安全审核](README.md#安全审核)。

本机校验需先执行 `npm ci --ignore-scripts`。可用 `node scripts/plugins/check-submission.mjs <基线SHA> <投稿SHA> --pr-author <GitHub登录名>` 预检 Git 变更。签发在受 `main` 分支限制的发布环境完成。

[SDK 契约](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/SDK.md) · [包和目录格式](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/PACKAGE.md)
