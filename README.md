# MultiLive

通过链接进入的多人屏幕共享房间。当前支持 **8 人在线、4 路标准共享**。第 5 路起需要共享者确认，并在连接和设备负载允许时接入；其他成员按需观看，不自动接收额外画面。观众可单独切换每路画质，也可同时观看多路高清。采集来源由浏览器选择和授权。右侧聊天室通过房间信令发送纯文本；最近 50 条消息保留在当前房间内存中，不写入磁盘。

## 交互原型

双击项目根目录的 `MultiLive.html` 即可离线体验。页面、脚本、样式、图片和音频都包含在这个文件中，可以单独复制。更新原型源码后，运行 `npm run build:prototype` 可重新生成该文件。

运行 `npm run dev` 后打开 [示例房间](http://127.0.0.1:5173/prototype.html)，也可以使用 [原型大厅](http://127.0.0.1:5173/prototype.html?lobby) 从空房间开始。原型还可以仅用 `npm run dev -w @multi-live/web` 启动。

示例房间预置四路画面，支持多路高清固定、第五路共享确认、弱网提示、聊天、快捷表情和房主管理。邀请面板提供链接、房间号与二维码。在同一浏览器的另一标签页打开链接，或在原型大厅输入房间号，即可体验双端互动。

房间连接面板可以检查浏览器，并演示 P2P 直连、TURN 中继与弱网状态。原型支持屏幕、窗口、标签页、摄像头和本地视频预览，其他标签页仍使用演示素材。播放设置可保存默认布局、共享音频偏好和动效开关。正式 WebRTC 房间入口为 `/`。

## 本机运行

要求 Node.js 22.12+。在项目目录安装依赖，然后启动前后端：

```powershell
npm install
```

```powershell
npm run dev
```

打开 `http://127.0.0.1:5173`。创建房间后，在底栏点「邀请成员」获取链接和二维码。其他成员可以直接打开链接，或在大厅的「连接房间」里粘贴本站的邀请链接。共享者点「共享屏幕」，在系统选择器中挑选来源。选择整个屏幕可能显示其上的通知。默认只共享视频。勾选底栏的音频选项后，能否共享仍取决于浏览器是否提供音轨。

在「主画面布局」下，点底部缩略图即可切换焦点，已选高清的画面也会留在主区域。「网格布局」同时展示已订阅的画面。只有一路可观看的共享时默认请求高清；有多路时默认流畅。点击画质按钮可在「流畅 / 高清」间切换。全屏时临时请求高清，退出全屏后恢复原策略。流畅档以约 320×180、最高 30 fps 为目标，高清档最高 1080p，实际画质仍取决于来源、网络、设备和带宽保护。

网络或设备吃紧时，先保住正在播放的标准流和高清流：暂缓新的高清／超额订阅，先压缩缩略图分辨率，持续恶化再对相应观看者暂停超额画面、降低高清帧率。标准名额空出后，最早的超额共享转为标准共享，不必重新选屏。连接恢复后按观看者逐步恢复，不会因一次良好采样就全部升档。码率预算与窗口阈值是首版保守配置，不代表公网容量保证。

本机地址可发起采集；另一台设备直接打开 `http://局域网IP` 通常不满足屏幕采集的安全上下文要求。跨设备发起采集时，请使用浏览器信任的 HTTPS 域名。关闭被共享的窗口、系统结束授权或手动停止时，不会自动回退到共享整屏。

同一浏览器标签页刷新后会尝试恢复房间会话，但浏览器不会恢复之前的屏幕采集授权，需重新点「共享屏幕」。当前是内存房间，服务重启后旧房间和邀请失效。

## 临时跨网分享（无需公网 IP）

分享者需要联网。已安装项目依赖时，在项目目录直接运行：

```powershell
npm run share
```

在 Windows x64（使用 x64 Node.js）上，命令会优先使用 PATH 中的 `cloudflared`。找不到时会从 Cloudflare 的 GitHub Releases 下载固定版本（约 56 MB），校验 SHA-256 后缓存到 `%LOCALAPPDATA%\MultiLive\tools`。不需要管理员权限，不修改 PATH，之后优先复用通过校验的缓存。若 GitHub 下载受限，或使用其他平台，请先 [安装官方 cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/) 并将它加入 PATH。

命令会构建正式前端、启动本机房间服务和 Cloudflare Quick Tunnel，验证后输出 `https://…trycloudflare.com` 并尝试用浏览器打开。不想自动打开时用：

```powershell
npm run share -- --no-open
```

如果申请临时地址时收到 `quick tunnel provisioning failed with status 429`，命令会等待 60 秒再申请一次。仍失败就退出，不会持续请求或打印不可用的公网链接。这发生在 Cloudflare 分配地址时，改本机端口或切换 QUIC/HTTP2 无法修复。可检查 [Cloudflare 状态](https://www.cloudflarestatus.com/) 后稍后重试；本机使用不受影响，运行 `npm run dev` 即可。

其他启动错误请查看退出码下方的诊断：DNS 或连接超时可先换一个网络重试；证书错误请检查系统时间、代理和证书，不要关闭 TLS 校验。若提示已有配置冲突，请查看 [Quick Tunnel 的限制](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/)；MultiLive 不会改动你的 Cloudflare 配置。

**在这个 HTTPS 页面创建房间**，点击「共享屏幕」选择来源，再点「邀请成员」，把完整链接发给对方。访客直接用浏览器打开并输入昵称，不需要安装任何工具。保持分享者浏览器和终端运行；在终端按 `Ctrl+C` 关闭房间和隧道。重新运行会生成新地址，旧邀请不会迁移。

Quick Tunnel 只提供公开网页和 WSS 信令，**不转发视频或音频**。该模式默认使用公共 STUN，也可通过 `STUN_URLS` 指定地址；不会使用现有环境中的 TURN 配置。两端必须能建立 WebRTC 直连，否则可能入房成功但看不到画面。用另一台设备的手机流量或其他网络验收；受限网络下如需更可靠的媒体连接，请用下文的固定部署和 TURN。临时入口面向公网，但加入已有房间仍需有效的完整邀请链接，请只发给信任的人。Cloudflare 临时隧道不保证可用性；如果本机已有 `cloudflared` 配置，参见 [Quick Tunnel 的限制](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/)。

## 构建与验证

```powershell
npm run build
```

```powershell
npm test
```

```powershell
npx playwright install chromium
```

```powershell
npm run test:browser
```

浏览器自动化使用动态合成轨道，验证双向媒体、取消／切换来源、刷新和停止共享。另有 8 人场景验证四路动态缩略、同一观众两路 1080p、其他观众仍看缩略，以及第 9 人无法入房。这不等于已经验证真实跨网、原生选屏或所有设备的持续帧率。

### 无公网环境时验证 TURN

中继测试会构建最新前端，在本机同源提供页面与信令。已安装 Playwright Chromium 后，可运行以下 PowerShell 命令，在 5174 上测试并保留正在运行的开发预览。省略 `PLAYWRIGHT_RELAY_PORT` 时，测试默认使用 5173。

```powershell
& { $env:PLAYWRIGHT_RELAY = '1'; $env:PLAYWRIGHT_RELAY_PORT = '5174'; try { npm run test:browser } finally { Remove-Item Env:PLAYWRIGHT_RELAY, Env:PLAYWRIGHT_RELAY_PORT } }
```

测试会启动一个只监听 `127.0.0.1` 的 UDP TURN 测试服务，使用本次生成的密钥，让两端都强制走中继。除了检查实际候选对和双向流量，还会在本机 UDP 转发中丢弃部分 RTP 媒体包，验证高清申请暂缓、已有画面仍在播放、丢包解除后恢复高清。这不是模拟 HTTP 限速，不需要公网、Docker 或 Go。此测试不验证生产 coturn、真实跨网、TCP/TLS 或原生选屏；仍需按[设计与验收](docs/superpowers/specs/2026-12-03-multi-live-design.md)执行人工测试。

五路共享验收还会记录第 5 位共享者的实际视频发送轨道数：未订阅时为 0、单人订阅后为 1、持续丢包保护时回到 0，恢复后重新变为 1。测试同时检查一条已固定的标准流仍在解码新帧、超额共享 ID 不变、未订阅的成员不会被自动拉入观看。

## 跨网部署与 TURN

1. 构建前端后运行 `npm start`。让 [HTTPS 反向代理示例](deploy/Caddyfile.example) 指向应用，生产环境把 `PUBLIC_ORIGINS` 设置为实际 HTTPS 源（含协议，无路径）；反代必须支持 WebSocket。应用默认监听 `127.0.0.1:3001`。
2. 为 ICE 配置可达的 `STUN_URLS` 和 `TURN_URLS`（多个地址用逗号分隔）。默认没有公共 ICE 服务，用于本机开发，不承诺外网可连。`TURN_SECRET` 与 coturn 的共享密钥相同，**只配置在服务端与 coturn**，浏览器收到的是短期凭证。
3. 可参考 [coturn Compose 示例](deploy/turn.compose.yml)。部署前为 coturn 单独配置 `TURN_REALM`、`TURN_PUBLIC_IP`、`TURN_SECRET`，检查公网映射。放行 UDP/TCP 3478 和 UDP 49160–49200；示例仅配置非 TLS 的 TURN，不包含 `turns:`，生产启用 TLS 回退时需另外配置证书和端口。不要把密钥或实际环境文件提交到代码库。
4. 两台设备分别使用不同的网络测试同一 HTTPS 邀请链接。普通页面允许直连或回退；在房主页面加 `?ice=relay` 后创建房间（生成的邀请也携带该参数），可强制两端只使用 TURN。通过 Chromium 的 `chrome://webrtc-internals`，或 Edge 的 `edge://webrtc-internals`，查看已选候选对和 `candidateType`，确认实际使用 `relay` 后再计为通过。页面能打开不代表 TURN 已通。

P2P 直连时对端可能看到彼此的网络地址；不要求注册不等于网络匿名。共享范围以浏览器选择为准。
