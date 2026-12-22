# Margin Chat

一个用于 Obsidian 桌面版的中文侧栏助手。把笔记正文、选区和多张本地插图发给视觉模型，也可离线整理成一组文件供 ChatGPT 网页版使用。无须其他插件、npm 安装或编译。

## 安装

1. 使用 Obsidian 桌面版 1.11.4 或更高版本。在库目录下打开 `.obsidian/plugins/`，不存在时创建。macOS Finder 按 Cmd + Shift + . 可显示隐藏文件。自定义配置目录的库请替换 `.obsidian`。
2. 把插件文件夹 `obsidian-chat` 放进去。确认 `.obsidian/plugins/obsidian-chat/main.js`、`manifest.json` 和 `styles.css` 同级。下载仓库源码时请把 `obsidian-chat-main` 改名为 `obsidian-chat`，避免嵌套两层。
3. 重启 Obsidian。在「设置 → 第三方插件」中允许使用社区插件并启用 **Margin Chat**。自写插件同样需要此开关。桌面插件具有本地文件访问能力，建议先审阅源码。
4. 打开图文笔记，点左侧工具栏的对话气泡。也可按 Cmd / Ctrl + P 搜索 Margin Chat。常用命令可在「设置 → 快捷键」中自行绑定。

## 两条最快路径

**沿用 ChatGPT 网页版**　无需 API Key。运行命令「直接导出当前笔记与配图给 ChatGPT」，确认后会打开临时文件夹。在文件夹中全选 `00-note.txt` 和所有 `Fig-xx` 图片，一起拖入 ChatGPT。正文里的【图 2】对应图片上方的 FIG. 02。若图片较多，可以从侧栏分批勾选导出。每批请附正文，图号保留不变。导出只在本地生成文件，不会自动把资料提交给网页。使用完请删除临时副本。

**在 Obsidian 中直接问**　点击侧栏顶部「设置模型」，选择服务商、输入 API Key、手填模型 ID 或点「获取模型」，保存。点眼睛查看正文和配图，点击缩略图排除不需要的图片，输入问题后按 Enter。Shift + Enter 换行。点击「停止」可取消请求，回答可复制为原始文本。API 调用使用服务商的计费账户，无法通过本插件使用 ChatGPT 网页登录态。

| 服务商 | 接口 | 配置提示 |
| --- | --- | --- |
| OpenAI | Responses | 选择账户可用、支持图像和文字输出的模型 |
| Gemini | OpenAI 兼容 Chat Completions | 使用 Gemini API Key，按服务端返回的模型 ID 填写 |
| Ollama | 本机 Chat Completions | 先运行 Ollama 并安装视觉模型，默认 http://127.0.0.1:11434/v1，可留空密钥 |
| 自定义 | Chat Completions 或 Responses | 填服务商的 Base URL，含所需版本路径，如 https://example.org/v1。仅支持 Bearer 认证或无认证 |

「获取模型」调用 GET /models，列表可能包括非聊天模型。部分服务不提供列表，可手填。若服务商只支持文本，请点「仅文字」。原生 Anthropic Messages 协议暂未实现。网络请求通过桌面 Node HTTP 客户端直连，不保证遵循系统代理。远端仅支持 HTTPS，本机回环可用 HTTP。

## 笔记与对话

- 执行「用当前笔记新建对话」或先选中一段包含图片链接的文字再执行「用选区和配图新建对话」。点击资料区的 × 可移除笔记。侧栏导出会包含输入框中的问题，不会附加聊天记录。
- 支持 `![[截图 1.png|500]]`、`![说明](../img/图%202.jpg)` 等常见嵌入。通过 Obsidian 链接解析器定位库内文件。重复引用同一文件只发送一次。PNG、JPEG、WebP、BMP、GIF 由客户端解码，长边最多 2048 像素，透明区域铺白，动态图只取静态帧。细小文字建议先裁剪。
- 不主动下载外链图片，不递归读取其他笔记或 PDF。HTML 图片、引用式图片、复杂 Markdown 嵌套不保证识别。尽量移除开头的 YAML 属性块、成对的 Obsidian 和 HTML 注释。选区可能截断标记，普通文本、链接、代码和图片中的敏感信息仍可能保留，请先预览。图片和标题也会交给选定的服务商。
- 载入时保存正文快照。首轮前可刷新，首轮成功后固定资料。切换笔记请用「新对话」。每次追问重发整份选中资料及最近最多 8 轮问答，可能增加费用。切换服务地址需新建对话。单张原图上限 40 MiB，API 附图 Base64 合计上限 24 MiB、正文限 12 万字符，本地导出附图编码合计上限 96 MiB。模型另有自己的限制。
- 模型输出按纯文本显示，不执行 HTML、自动加载外链或修改笔记。聊天记录只保留在当前面板内存，关闭面板前请复制需要的回答。服务商端的保存策略另计。OpenAI Responses 请求指定 `store: false`。
- 密钥使用 Obsidian SecretStorage 按接口地址分开保存，可在 Obsidian 密钥管理中查找 `margin-chat-` 前缀。它是共享密钥库，其他已授权插件也可能访问。普通设置在本地 `data.json`，该文件已从 Git 排除。

## 开发与验证

主文件 `main.js` 是未压缩的 CommonJS 源码，样式位于 `styles.css`。运行时只使用 Obsidian、Electron 和 Node 内置能力。使用 Node.js 22+ 在仓库根目录运行以下命令。

```sh
node --check main.js
node --test tests/chat.test.cjs
```

自动测试使用模拟 Obsidian 对象、画布替身和本机 HTTP 服务，不访问真实密钥或外部模型。实际验收时建议新建一篇测试笔记，插入两张不同截图并重复引用第一张。先检查预览只显示两张，再取消图 1 导出，确认图 2 与正文编号一致。恢复全部图片后选择视觉模型进行逐图提问，再切换笔记追问，检查侧栏是否仍固定原文。
