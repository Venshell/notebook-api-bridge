# Notebook API Bridge

把你自己的、已登录浏览器中的 Notebook 推理服务接到本机 OpenAI Chat Completions 兼容接口。以魔搭 Notebook 为例；模型 ID、监听端口、工作区和 Chromium 调试配置都可换。模型仍在 Notebook 中计算。

终端 CLI 和模型 API 桥使用相同的传输机制，各自连接专用终端。

- **终端 CLI**：在本机敲命令，在 Notebook 里执行并实时拿回输出。不需要先部署模型，最容易先跑通。
- **模型 API 桥**：把 Notebook 里只监听 `127.0.0.1` 的 OpenAI 兼容推理服务，接到本机 `http://127.0.0.1:18766/v1`，供任意 OpenAI 兼容客户端使用。

## 🤖 一句话让 AI Agent 帮你配置

复制下面这段话，发给能操作你电脑的 AI Agent。

> 请阅读 https://github.com/Venshell/notebook-api-bridge 的 README 和源码，检查本机环境，配置浏览器 CDP 连接，部署 Notebook Worker，启动常驻守护进程和 OpenAI 兼容 API 桥接服务，根据实际模型配置推理能力，完成终端命令、文件传输和 API 调用的端到端验证并报告结果，尽量自主完成，仅在需要登录、浏览器授权或缺少必要信息时提示我，不要导出 Cookie、泄露密钥或覆盖已有服务。

## 它是怎么工作的

Notebook 没有 SSH、也没有公网入站端口，但你已经登录的浏览器里有一个能用的网页终端。这个项目就把那个终端当成串行链路：

```text
本机 CLI / API 客户端
      ↓
Windows: src/bridge.mjs ── Edge CDP ──▶ 已登录的魔搭工作区页面
                                            ↓ 合成粘贴事件写入协议帧
                                      网页 xterm 终端
                                            ↓ stdin
                                      Notebook: worker.py
                                            ↓
                              Bash 命令，或本地推理服务 127.0.0.1:8765
                                            ↓ stdout 打印分帧结果
本机 ◀── 轮询无障碍树（Accessibility tree）读回终端文字并拼帧
```

写入靠对 xterm 的 helper textarea 派发粘贴事件；读出靠终端的屏幕阅读器/无障碍模式——xterm 本体是 canvas 直接读不到文字，但无障碍树里有它显示的文本行。请求和响应都切成带序号、偏移量和随机标记的 base64 分帧，读取时可按偏移量重新请求缺失的响应帧。若未收到完整结果，请先确认远端执行状态，避免重复执行命令。

全程不导出 Cookie、不经过第三方中继、不开公网端口。代价是：Edge 必须开着、目标终端必须保持选中、吞吐受无障碍树轮询限制，只适合命令和文本生成这类小流量。

## 快速开始：终端 CLI

前置条件：Windows 本机装好 Node.js 22+；Edge 已登录魔搭；一个正在运行的魔搭 Notebook 实例。

1. **克隆仓库**（无需 `npm install`，零依赖）：

   ```powershell
   git clone https://github.com/Venshell/notebook-api-bridge.git
   cd notebook-api-bridge
   ```

2. **开启 Edge 本机调试**。在 Edge 里打开远程调试（`edge://inspect` 页面里的相关开关，不同版本位置略有差异），确认 Edge 用户数据目录下生成了 `DevToolsActivePort` 文件。本项目靠这个文件定位本机 CDP 连接；首次连接时 Edge 会弹授权确认，点允许。注意 CDP 等于完整的浏览器控制权，只在本机、只对自己信任的进程开启。

3. **把 worker 放进 Notebook**。在魔搭工作区里新建一个目录（例如 `/mnt/workspace/notebook-cli/`），把本仓库的 `notebook/worker.py` 和 `notebook/terminal_worker.py` 上传到同一目录。

4. **启动命令 worker**。在工作区里新开一个**专用终端**，打开终端的屏幕阅读器/无障碍模式，然后运行：

   ```bash
   cd /mnt/workspace
   python3 -u /mnt/workspace/notebook-cli/terminal_worker.py
   ```

   看到 `QTC_COMMAND_READY v5` 即就绪。将终端展开至至少 37 行，**保持这个终端被选中**，且只保留一个这样的终端——本地靠标题和就绪标记定位它，多开会定位失败。关闭这个终端即停用命令通道。

5. **在本机启动守护进程并发命令**。在仓库目录运行以下命令。

   ```powershell
   npm run terminal -- --daemon   # 保持这个窗口运行
   # 另开 PowerShell，在同一仓库目录运行以下命令
   npm run terminal -- --exec 'pwd; nvidia-smi -L'   # 单次命令，退出码原样返回
   npm run terminal                                   # 交互模式，一行一条，:quit 退出
   ```

   交互模式和 `--exec` 都通过守护进程复用 CDP 连接。首次连接或断线重连时可能需要 Edge 授权。同一 worker 的前台命令共享工作目录和导出变量。默认限时 60 秒，`--timeout` 最长 300 秒；不支持 `vim`、`top` 等交互程序，也不支持命令启动后再输入。

## 快速开始：模型 API 桥

1. 先在 Notebook 里启动一个只监听 `127.0.0.1:8765` 的 OpenAI 兼容服务（支持 `/v1/models`、`/v1/chat/completions`、Bearer Key，需要流式则支持 SSE）。已有 vLLM / Transformers 服务可直接复用；没有的话参考 `notebook/serve_transformers.py`。上游 Key 放在 Notebook 的 `~/.notebook-api-bridge-key`（可用 `NOTEBOOK_UPSTREAM_KEY_FILE` 改）。
2. 把 `notebook/worker.py` 放进 Notebook，在另一个专用终端打开无障碍模式后运行 `python3 -u worker.py`，看到 `Q5_BRIDGE_READY` 后保持该终端选中。它与终端 CLI 的 worker 不共用终端，同时用时各自选中对应终端再发请求。
3. 本机在仓库目录运行 `npm run start`。首次启动会在 `%LOCALAPPDATA%\NotebookApiBridge\api-key.txt` 生成随机本地 Key；桥只监听 `127.0.0.1:18766`。
4. 先冒烟验证再连客户端：`npm run smoke -- 18766 short`。然后按下面「客户端配置」把你的 OpenAI 兼容客户端指向 `http://127.0.0.1:18766/v1`，Key 填本地 Key 文件里的值，模型 ID 与上游一致。

## 常见问题

| 现象 | 多半是 | 处理 |
|---|---|---|
| `Edge CDP is not enabled` | Edge 没开本机调试，或 `DevToolsActivePort` 不在默认位置 | 开启 Edge 远程调试；或用 `NOTEBOOK_CDP_PORT_FILE` 指定该文件路径 |
| 等授权超时 | Edge 弹了调试授权但没点 | 允许本机守护进程连接，保持其运行 |
| `Select the QTC command terminal...` | worker 终端没选中、无障碍模式没开，或 worker 没启动 | 回到工作区选中那个终端，确认能看到 `QTC_COMMAND_READY v5` |
| `Multiple command terminals found` | 开了多个 worker 终端或多个工作区标签页 | 只保留一个 |
| `QTC response lost` | 终端失焦、被切走，或上一条命令还在跑 | 恢复终端可见性，先核对远端执行结果再决定是否重试 |
| `Notebook is busy`（429） | 上一笔请求还没结束 | 等它完成，通道并发为 1 |
| 命令里的后台任务被杀 | worker 在命令结束时会清理整个进程组 | 使用 `--background --exec` 启动并通过 `--tail` 查询，最长 300 秒 |

## 客户端配置

| 客户端字段 | 值 |
|---|---|
| API 模式 | OpenAI 兼容 / Chat Completions（不是 Responses） |
| API Base URL | `http://127.0.0.1:18766/v1` |
| API Path（如界面有独立字段） | `/chat/completions` |
| Model | 与上游一致，默认 `notebook-model`，可用 `NOTEBOOK_MODEL_ID` 改 |
| Key | 本地 Key 文件 `%LOCALAPPDATA%\NotebookApiBridge\api-key.txt` 里的值 |

不要在 Base URL 里重复填写 `/chat/completions`，也不要把 Edge 调试端口 `9222` 填到客户端。关闭会把请求转给外部代理的“提高网络兼容性”选项。根路径 `/health` 不属于此接口；可用 `GET /v1/models` 检查。

## 本机启动和验证

依赖 Node.js 22+，无需 `npm install`。从仓库目录运行：

```powershell
npm run start
```

如果已有桥接进程在监听 `18766`，直接使用它，不必再启动一份；`start.ps1` 会检测正在监听的端口，不停止现有进程。前台启动可用 Ctrl+C 结束。首次启动在配置的 Key 路径创建随机 Key，已有文件不覆盖。

```powershell
npm test                        # 离线验证 HTTP 鉴权、多轮长请求、SSE、错误处理
npm run smoke -- 18766 short    # 真实验证模型列表、流式分块和 [DONE]
npm run smoke -- 18766 long     # 用较长多轮对话实测
```

## 换 Notebook 或模型

1. 先在 Notebook 里启动一个只监听 `127.0.0.1` 的 Chat Completions 兼容服务。它需支持 `/v1/models`、`/v1/chat/completions`、Bearer Key 以及 SSE（若需要流式）。复用你已有的 vLLM / Transformers API；不需要公开端口。
2. 在 Notebook 的专用终端运行 `python3 -u worker.py`，确认显示 `Q5_BRIDGE_READY v2`。打开 IDE 终端的屏幕阅读器/无障碍模式，选中此终端，不要选中 Bash 或其他 Python 会话。
3. 在 Windows 打开已授权调试的 Chromium 浏览器，并进入你的目标工作区。使用 `DevToolsActivePort` 文件定位调试连接；仅连接本机、不导出 Cookie。复用已经开启的 Edge 会话即可。
4. 在本机设置必要的变量，启动桥接，先运行 `short` 冒烟测试再连客户端。Windows 与上游模型 ID 要一致。

| 变量 | 设置位置 | 默认 |
|---|---|---|
| `NOTEBOOK_MODEL_ID` | Windows / Notebook 示例服务 | `notebook-model` |
| `NOTEBOOK_LOCAL_PORT` | Windows | `18766` |
| `NOTEBOOK_LOCAL_KEY_FILE` | Windows | `%LOCALAPPDATA%\NotebookApiBridge\api-key.txt` |
| `NOTEBOOK_CDP_PORT_FILE` | Windows | Edge 用户数据目录中的 `DevToolsActivePort` |
| `NOTEBOOK_WORKSPACE_URL` | Windows | `https://www.modelscope.cn/code/workspace` |
| `NOTEBOOK_UPSTREAM_PORT` | Notebook | `8765` |
| `NOTEBOOK_UPSTREAM_KEY_FILE` | Notebook | `~/.notebook-api-bridge-key` |

工作区可换，但浏览器桥接依赖有可访问性输出的 xterm 终端，其他 IDE 没有逐一验证。`NOTEBOOK_WORKSPACE_URL` 只接受精确的 HTTPS origin 和路径，不接收带凭据的 URL。模型如果没有现成 API，可以参考 `notebook/serve_transformers.py`（需要模型支持的 PyTorch、Transformers、Accelerate 和 tokenizer；只读本地权重，不自动下载或执行模型仓库代码）。该示例不替换当前云端启动流程。

```bash
export NOTEBOOK_MODEL_ID='your-model-id'
python3 -u serve_transformers.py --model-dir /absolute/path/to/local-model --device cuda:0
```

## 协议和边界

- 客户端在每次请求中重传完整 `messages`；本地无会话存储。支持 `system` / `user` / `assistant`，最多 256 条、请求最多 256 KiB，最后一条必须是 `user`。
- `stream:true` 原样转发 SSE，可请求 `stream_options.include_usage`。单笔生成独占一个终端；并发会收到 429。默认关闭图片和工具功能。Responses API 不受支持。示例后端最大总上下文 16,384、生成上限 2,048 token；实际模型可更低。
- 只绑定 `127.0.0.1`，拒绝带 Origin 的网页请求，不提供 CORS；桌面客户端的无 Origin 请求仍须 Bearer Key。不公开 API 和 CDP 调试端口，不使用 Cookie、反向代理或公网转发。不要提交 Key、浏览器配置、模型权重或日志。一次只运行一个连接同一 Q5 终端的桥接进程。

## 图片与函数调用（可选，示例后端）

文本桥不必切换。示例后端把图片输入做成通用适配器接口（`notebook/vision.py`）：适配器接收渲染好的提示词文本和解码后的图片列表，返回可直接喂给 `model.generate` 的输入。内置两种，`--vision-adapter auto`（默认）按 tokenizer 是否认识图片占位符自动选：

- `image-pad`：chat template 每张图输出一个占位符 token（默认 `<|image_pad|>`，可用 `--vision-pad-token` 改），适配器按图片处理器的 patch 网格把它展开成实际视觉 token 数。
- `auto-processor`：直接用检查点自带的 `AutoProcessor(text=..., images=...)`，适合大多数带 processor 的视觉语言模型。

自己的后端也可以实现同一个接口：任何接受 `text=`、`images=` 并返回模型输入映射的可调用对象，都能作为 `processor` 传给 `worker.make_handler`；消息解析、图片校验和工具调用序列化在 `notebook/features.py`，与具体模型无关。

启用时先确认检查点支持视觉/工具调用，再启动示例服务（loader 按模型选，视觉模型一般用 `image-text-to-text`，特定架构可用对应预设）：

~~~bash
export NOTEBOOK_ENABLE_VISION=1
python3 -u notebook/serve_transformers.py --model-dir /path/to/your-model --loader image-text-to-text --device cuda:0 --vision --tools
# 在另一个专用终端，用同样的 NOTEBOOK_ENABLE_VISION=1 启动：
python3 -u notebook/worker.py
~~~

Windows 启动 bridge 时设置 NOTEBOOK_ENABLE_VISION=1 与 NOTEBOOK_ENABLE_TOOLS=1，再运行 node tools/smoke-features.mjs all。先通过实测，再在客户端模型设置里开启视觉与工具使用。如果已有兼容上游，则不必使用示例 Transformers 启动器。

- 接受 OpenAI 格式的 image_url，但只接受请求体内嵌的 PNG/JPEG/WebP，不从互联网、文件路径或内网地址取图。默认最大四张、各 1 MiB，请求总计 2 MiB。图片会等比缩到最长边 1024。
- 函数调用支持 tools、tool_choice、tool_calls 和 tool_call_id。桥只返回模型建议调用的函数，不执行任何工具。带候选工具的流会先缓存生成结果，解析后一次发出结构化 tool_calls；普通文本流不变。
- 替换正在运行的推理进程前，先确认显存是否容得下新旧两份权重，并预留权重重载时间。


## Windows 终端 CLI

在 Edge 登录魔搭并开启本机 CDP。在 Notebook 把本仓库的 `notebook/worker.py` 和 `notebook/terminal_worker.py` 放到同一个新目录里。在**单独的新终端**打开屏幕阅读器/无障碍模式，保持选中该终端，再运行：

```bash
cd /mnt/workspace
python3 -u /mnt/workspace/notebook-cli/terminal_worker.py
```

保持 QTC 终端至少 37 行，建议最大化面板，执行中不要缩小窗口。发送前检测到行数不足会拒绝执行。如果发送后回包丢失，先检查远端状态再决定是否重试。

QTC v5 需要同步更新上述两个文件并重启命令 worker。1950 字节以内的 JSON 请求由 QTCX 将启动、输入与首次读取合为一行，长请求仍按协议分帧。CLI 在页面中按请求标识筛选无障碍行，轮询间隔由 20 ms 退避到 200 ms，按字节偏移读增量。Q5 仍独立运行。

QTC v5 在桥收到完整回包并确认请求标识、末帧编号和字节数后才更新 IDE 屏幕。空闲时保留最近两次结果的退出码和各自最后四行摘要，长行截取末尾。完整可打印输出会进入 IDE 终端的普通回滚缓冲区，受 IDE 历史行数设置限制。输出可能含敏感信息，请勿在共享屏幕上运行涉及密钥的命令。Windows CLI、后台日志和 Q5 不受此显示规则影响。更新后需重启本机 daemon 和命令 worker。

出现 `QTC_COMMAND_READY v5` 后，在 Windows PowerShell 从仓库目录运行：

```powershell
node .\src\terminal-cli.mjs --daemon       # 在独立窗口启动一次，Ctrl+C 停止
# 另开 PowerShell 运行
node .\src\terminal-cli.mjs --exec 'pwd'   # 单次命令，返回 Notebook 中的退出码
node .\src\terminal-cli.mjs --cwd /mnt/workspace --timeout 120  # 连续手动输入，:quit 退出
```

也可以用 `npm run terminal -- --exec 'pwd'`。输出实时显示（stdout 和 stderr 合并）；同一 Linux worker 的前台命令共享物理目录及导出变量，重启 worker 清空。每次启动 Bash，通过 EXIT trap 保存最多 512 KiB 的状态，依赖 memfd、/proc 和 GNU env/readlink。超时或取消不写回，exec 或替换 EXIT trap 可能导致状态无法保存。别名、函数和未导出变量不保证保留。这不是完整的交互式终端，不支持 `vim`、`top` 或命令启动后的 stdin 输入。默认每条限时 60 秒，最长 300 秒。关闭 Notebook 中的专用终端即可停用。

用 `--background --exec 'your-command'` 获取 16 位任务号，`--tail 任务号` 查询 running 或 exit N 和最近 32 KiB 合并日志。后台任务继承启动时的状态，独立运行，沿用命令超时。最多 8 项，满时淘汰最早已结束的记录。退出 worker 会清理任务。

守护进程按工作区 URL、根目录、Edge 端口文件和本地密钥目录区分 Windows 命名管道，首次请求建立 CDP 连接，断线后下次请求重新连接，可能需重新授权。管道通过 TLS-PSK 验证双方，独立随机密钥保存在本地 API Key 同目录的 qtc-*.key，请限制目录访问。最多 16 个已接收请求串行运行，排队或通信空闲 10 分钟断开。客户端断开会取消请求，重启不重放未确认命令。

### 文件传输

Windows 端可通过 NOTEBOOK_WORKSPACE_ROOT 指定 Linux 工作区根目录，默认 /mnt/workspace。请在启动 daemon 和 CLI 的两个窗口中设置相同的值，变更后重启 daemon。路径须为绝对路径，末尾不带斜杠。

```powershell
node .\src\terminal-cli.mjs --upload D:\work\package.zip
node .\src\terminal-cli.mjs --fetch https://example.org/package.zip package.zip
```

已有公开 HTTPS 直链时，替换示例 URL 和文件名，Notebook 通过 curl 直接下载，QTC 只传命令。目标为工作区根目录下的新文件，文件名限英文数字、下划线、点和连字符，开头只允许英文数字和下划线。依赖 mktemp、curl 和支持硬链接的目标文件系统。勿传带凭据的 URL。桥不会自动公开本机文件。

本机文件用 --upload。此功能仅适用于与魔搭同源 IDE 框架和文件树结构兼容的页面，其他平台可使用 --fetch。保持唯一一个目标工作区，在 IDE 资源管理器展开配置的根目录（例如 DSW-GPU 的 /mnt/workspace），确保根行可见且没有遮挡。守护进程复用 CDP，通过浏览器原生文件拖放交给已登录 IDE，文件内容不进入 QTC，不导出 Cookie。与 ModelScope Workspace 云端目录分开。单文件最多 512 MiB。上传期间保持窗口布局，使用新文件名，已显示同名项会被拒绝。最多等待 60 秒确认文件树出现对应路径，虚拟列表未显示时请核对远端目录，避免重复操作。重要文件请另核 SHA-256。

CLI 不监听 HTTP 端口，不接入模型的工具调用，不读取浏览器 Cookie 或 API Key。只在自己信任的 Windows 和 Notebook 上启用；命令拥有 Notebook 当前账户的权限。CLI 与模型 API 的 Q5 worker 不共享终端，同时使用时须各自选中对应终端再发请求。

## License

AFY-1.0 (All For You). All for you. See [LICENSE](LICENSE).
