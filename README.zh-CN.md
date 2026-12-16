# OpenCode 桌面端上下文编辑器

[English](README.md) · [MIT 许可证](LICENSE)

在 [OpenCode 桌面端](https://opencode.ai/docs/build/plugins/gui/) 直接编辑本地会话。可以修正消息、插入一轮问答，或按工具名批量清理调用记录。撤销按会话独立保存，一批删除只需撤销一次。

![示例会话中按工具名选中了两次 read 调用](docs/session-context.png)

插件直接读写本地 SQLite 数据库。**首次使用前请备份数据库，等当前回复生成完毕再编辑。** 备份时使用 SQLite 的一致性备份方式，避免只复制仍有未合并 WAL 数据的主文件。

## 从源码安装

使用 Node.js 24 和 npm。插件面向提供实验性 GUI 接口的 OpenCode V2 桌面端。仓库不包含构建产物。

1. 克隆仓库到全局插件目录并构建：

   ```sh
   git clone https://github.com/FangZhangTNS/opencode-desktop-context-editor.git ~/.config/opencode/plugins/opencode-desktop-context-editor
   cd ~/.config/opencode/plugins/opencode-desktop-context-editor
   npm ci
   npm run build
   ```

2. 编辑全局 `~/.config/opencode/opencode.json` 或 `opencode.jsonc`，将插件路径追加到已有的 `plugins` 数组。相对路径以配置文件所在目录为准。

   ```json
   {
     "plugins": ["./plugins/opencode-desktop-context-editor"]
   }
   ```

3. 打开本地会话，查看时间线右下方的列表按钮。若未显示，在「设置 → 扩展 → 插件」中检查 `context-editor` 是否启用，并确认 `dist/index.js` 和 `dist/gui-experimental.cjs` 都已生成。

更新时替换源码并重新安装依赖、构建。桌面端会热加载本地 GUI。卸载时移除配置中的插件条目。已保存的编辑和撤销文件会保留。

## 使用

首次使用默认显示英文。在会话浏览器、消息编辑器或插入弹窗的标题栏点击 **中文** 或 **English** 即可切换。OpenCode 在本机记住语言偏好，所有会话和窗口共用，重启后仍然有效。切换语言会保留草稿、勾选项和搜索内容。

| 任务 | 操作 |
| --- | --- |
| 编辑与插入 | 点击时间线旁的铅笔编辑消息。加号会在当前消息之后插入一条用户或助手消息。按按钮提示再次点击确认。 |
| 浏览历史 | 点击列表按钮，默认定位到最新消息。顶部可加载更早的消息，每页 30 条。 |
| 查找 | 按 `Ctrl+F` 或 `Cmd+F`，用 `Enter` 和 `Shift+Enter` 前后跳转。焦点在搜索框内时，`Esc` 先清空关键词，再按一次关闭面板。 |
| 批量删除 | 在侧栏按块类型或工具名选择，核对已选内容后确认删除。窄窗口下选择栏位于顶部。 |
| 处理草稿 | 逐条保存或还原。草稿只保存在当前面板里，批量删除或撤销前需先处理。 |
| 撤销 | 点击面板顶部的撤销按钮并确认，从本会话最近一次修改开始恢复。 |

搜索范围是**已加载**的正文、思考、工具名和输入摘要，不包括完整工具输出。搜索不会把批量选择范围限制在匹配项内。编辑时保留未知类型的块，识别出的签名或加密推理默认只读。

## 存储与配置

默认路径适用于标准本地安装。自定义环境变量需要对桌面进程生效，仅在构建终端中设置不会改变正在运行的桌面端。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `OCE_DB_PATH` | 先读取 `OPENCODE_DB`，否则使用 `~/.local/share/opencode/opencode.db` | 本地 SQLite 文件。 |
| `OCE_UNDO_DIR` | `~/.config/opencode/plugin-data/context-editor/undo` | 撤销目录。不同数据库应使用不同目录。 |
| `OCE_UNDO_MAX_ENTRIES` | `30` | 每个会话的记录条数上限，最小为 `1`。 |
| `OCE_UNDO_MAX_BYTES` | `52428800` | 每个会话的快照字节预算，默认 50 MiB，最小为 `1024`。 |

**撤销文件包含原始消息，可能含有敏感正文、附件或工具输出。** 插件将快照保存为本地 JSON，不额外加密。不要将其放入代码仓库、同步目录或问题报告。数据库修改成功后从最旧的记录开始清理，最新一条即使单独超出预算也会保留。

在消息的非代码区域写入 `[[image: /path/to/image.png]]`，桌面进程会自动读取本地路径并显示缩略图，点击可放大。支持 PNG、JPEG、GIF、WebP、BMP 和 AVIF，每张不超过 8 MiB。插件检查扩展名和文件头，图片路径不限于当前项目。

## 兼容性与限制

- 支持 V2 的 `session_message.data.content` 内嵌格式和 OpenCode 2.4.3 使用的 `session_part` 分表格式。操作栏依赖桌面时间线的页面结构。其他数据库结构及远程会话不在支持范围内。
- 写操作使用 `BEGIN IMMEDIATE`。数据库与快照目录均需可写。快照写入失败时回滚数据库修改，但数据库与文件系统不能在进程崩溃时保证跨系统原子性。
- 撤销前会校验目标行是否仍处于修改后的状态。发生冲突时保留当前数据和快照。旧快照缺少校验信息时无法发现所有外部改动。撤销不会收回已发送给服务商的内容，也不能逆转工具在外部执行的操作。
- 页面没有显示修改时，先处理草稿再刷新窗口。数据库繁忙时等其他写入完成后重试。不要通过手工修改快照强制撤销。

## 开发与测试

在项目根目录执行 `npm ci` 后运行以下命令。单元测试使用 [Bun](https://bun.sh/) 1.3，GUI 集成测试使用 Node.js 24 和构建后的插件包。

```sh
npm run typecheck
npm run build
npm test
npm run test:gui
```

`npm run watch` 监听 GUI 及内嵌 Worker 的变动。默认测试使用临时目录和合成数据。可选的数据库回归测试通过 `CORPUS_DB_PATH` 指定离线测试库，库内需有 `session_part` 表及两种存储格式的会话各至少一条。测试自动选择会话，只修改临时副本。

反馈问题时请提供系统与 OpenCode 版本，并用虚构消息描述复现步骤。不要附上会话库、撤销文件、个人路径或未经脱敏的日志。
