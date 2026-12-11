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

打开 `http://127.0.0.1:5173`。创建房间后，可在底栏直接复制邀请链接或打开二维码。其他成员可以直接打开链接，或在大厅的「连接房间」里粘贴本站的邀请链接。共享者点「共享屏幕」，在系统选择器中挑选来源，并按浏览器提供的选项选择是否包含来源声音。选择整个屏幕可能显示其上的通知。

共享时可在底栏开启麦克风并调节增益。麦克风音频与所选来源提供的音频合并发送，结束共享时释放麦克风。播放音量只影响当前设备。主画面布局只播放当前焦点的声音，进入全屏改为播放全屏画面的声音。网格未全屏、缩略图和本地预览保持静音。浏览器拦截自动播放时，可在当前画面点击「启用声音」。普通主画面按视频比例调整大小，全屏时优先显示完整画面。

「主画面布局」上方只显示一个大窗口，下方列出全部可观看的共享。点缩略图替换主画面；未订阅的超额共享会显示「点击观看」，不会提前加载。「网格布局」同时展示已订阅的画面。调高清不会额外打开主窗口。只有一路可观看的共享时默认请求高清；有多路时默认流畅。点击画质按钮可在「流畅 / 高清」间切换。全屏时临时请求高清，退出全屏后恢复原策略。手机或平板全屏观看横向共享时，会在浏览器允许的情况下自动切换横屏；退出时解除方向锁定。竖向共享不会强制旋转，无法自动横屏时可关闭系统方向锁定并手动转动设备。流畅档以约 320×180、最高 30 fps 为目标，高清档最高 1080p，实际画质仍取决于来源、网络、设备和带宽保护。

桌面端右侧聊天室随页面滚动停留在视口内，消息列表可以独立滚动。窄屏时聊天室位于画面下方。新聊天消息会作为滚动弹幕显示在当前选中的远端主画面或全屏画面上。其他共享、缩略图和网格未全屏时只在聊天室显示消息。切换画面时不重播历史消息。底栏「弹幕设置」可开关弹幕、调节字号、速度和不透明度，也可恢复默认。设置保存在当前浏览器。默认一条弹幕用 12 秒横穿画面，速度调整从下一条起生效。系统启用「减少动态效果」时，消息仍可在聊天室阅读。

网络或设备吃紧时，先保住正在播放的标准流和高清流：暂缓新的高清／超额订阅，先压缩缩略图分辨率，持续恶化再对相应观看者暂停超额画面、降低高清帧率。标准名额空出后，最早的超额共享转为标准共享，不必重新选屏。连接恢复后按观看者逐步恢复，不会因一次良好采样就全部升档。码率预算与窗口阈值是首版保守配置，不代表公网容量保证。

本机地址可发起采集；另一台设备直接打开 `http://局域网IP` 通常不满足屏幕采集的安全上下文要求。跨设备发起采集时，请使用浏览器信任的 HTTPS 域名。关闭被共享的窗口、系统结束授权或手动停止时，不会自动回退到共享整屏。

同一浏览器标签页刷新后会尝试恢复房间会话，但浏览器不会恢复之前的屏幕采集授权，需重新点「共享屏幕」。当前是内存房间，服务重启后旧房间和邀请失效。

## Windows 远程协助（预览）

Windows Host 最高采集与编码 1920×1080、30 fps，所有访客共同接收同一固定编码流。浏览器共享则可按观看者选「流畅」「高清」或「超清」；超清目标为 1080p30、最高约 6 Mbps，保护策略可能按压力或带宽将实际档位调低，播放器会显示实际应用档位。Host 可以创建房间，也可以通过邀请加入其他启用远控的房间。普通浏览器共享不具备被控能力。`npm run share` 默认启动临时公网远程协助；构建 Host、本机测试、自管 HTTPS 入口及停止方式见 [Windows Host 使用说明](apps/host/README.md)。

## 临时跨网分享（无需公网 IP）

分享者需要联网，访客不需要安装工具或注册。Windows x64 上会优先复用系统或现有的 OpenSSH（`ssh` 和 `ssh-keygen` 必须配套），找不到时自动准备便携版；其他平台的仅观看模式需要自行安装 OpenSSH 客户端。项目自带 [Pinggy 的主机公钥](apps/server/src/pinggy.known_hosts)，已核对 [官方 RSA 指纹](https://pinggy.io/) `SHA256:nFd5rfJMGuZXvfeRzJ/BtT3TfksAxTWMajcrHRcI7AM`。启动时只用这份记录严格校验，不需要首次手动接受，也不会修改用户或系统的 SSH 配置。MultiLive 用 OpenSSH 附带的 `ssh-keygen` 为每次启动生成一把临时 Ed25519 客户端密钥，以免账号方式认证。密钥不会写入用户的 `.ssh`，不读取现有密钥或 SSH agent；启动失败或关闭后会清理。在 Windows 上优先使用系统 OpenSSH 自带的配套 `ssh` 和 `ssh-keygen`，避免不同实现的密钥文件权限不兼容。

在项目目录运行：

```powershell
npm run share
```

默认模式需要 **Windows x64、Node.js 22.12+（含 npm）和网络**。从源码直接启动即可：已有 npm 依赖、FFmpeg、Go 和 OpenSSH 会按需复用；缺少时自动按锁文件安装 npm 依赖，或从固定发行来源下载并校验原生工具。启动器会构建 Windows Host，并把 FFmpeg 路径传给它，无须先设置 `MULTILIVE_FFMPEG`。首次准备后，原生工具和 Host 构建产物缓存在 `.multilive-cache/`；不会修改系统 PATH 或安装服务。需要手动指定编码器时，仍可把 `MULTILIVE_FFMPEG` 设为兼容程序的绝对路径。依赖失败时不会开启隧道。FFmpeg 原站无法下载时会自动尝试同一发布者的 GitHub 地址；两个来源都必须通过同一个 SHA-256 校验。若两个来源都无法访问，可换网络重试，或将 `MULTILIVE_FFMPEG` 指向已安装的可信编码器。

准备完成后，命令构建前端，在独占的回环端口启动房间服务，优先连接 tunl.online（TCP 2222）。首次失败后最多重试 3 次，每次最多等 25 秒，失败后间隔 1 秒；全部失败才会改用 Pinggy（`free.pinggy.io` 的 TCP 443）。公网 HTTPS 和 WSS 检查通过后，启动器会在本机打开 MultiLive。用自己的昵称创建或加入房间，点「共享屏幕」→「本机主屏（可申请远控）」才开始采集和发布。画面归在当前成员名下。从「邀请成员」复制公网邀请，访客加入后可对这路画面申请控制，在同一个房间页面逐次批准或拒绝。点「停止共享」只结束画面和控制，按终端 `Ctrl+C` 才关闭房间和隧道。从管理员终端运行时，托管启动器会为当前桌面用户启动普通权限的 Host。若普通权限启动失败，请查看终端提示。

不需要远控，或者分享者不是 Windows x64 时，用仅观看模式。它不启动 Host，仍可在浏览器中共享屏幕：

```powershell
npm run share -- --view-only
```

仅观看模式可加 `--no-open`，之后手动打开终端显示的公网首页。主屏远控需要通过启动器自动打开的本机入口进入房间。若已从管理员终端启动、但 Windows 未提供普通 UAC 关联令牌，tunl.online、Pinggy、显式本机和自管 HTTPS 模式都可由本机用户确认，仅对本次共享回退。管理员共享可操作已提权的应用，访客仍需逐次获得批准。参见 [Windows Host：缺少普通 UAC 令牌时](apps/host/README.md#缺少普通-uac-令牌时)。

要跳过 tunl.online、直接使用 Pinggy，可运行：

```powershell
npm run share -- --provider pinggy
```

Pinggy 免费隧道单次最多约 60 分钟；分享者终端和房间页面会在预计剩余 10 分钟提醒一次，最后 5 分钟每分钟提醒。页面在共享区上方显示琥珀色提示，最后 5 分钟变为红色。全屏时提示位于画面下方。时间从本次 SSH 启动估算；以服务商实际断开为准，断开后房间关闭，重开换地址。**访客首次打开链接时要自行确认 Pinggy 提示页**，命令行探针通过不代表浏览器已经能入房。本机开发仍可运行 `npm run dev`。

### tunl.online 运行诊断

链接发布后，每隔约 30 秒检查公网入口，只在失败阶段变化或恢复时记录，不会因探针失败自动关闭房间或更换地址。如果 SSH 退出，终端会显示退出码、取得地址后经过的时间和可识别的断线原因，不打印 SSH 原始日志。Windows 报 `4294967295` 时同时显示 `-1`；只凭该退出码无法判断原因。隧道真正断开后需重启分享并发送新邀请。

**使用限制：** tunl.online 的请求检查器可能记录 HTTP 请求和响应，仅推荐用于非敏感房间。项目固定了[联网测试时观测到的公钥](apps/server/src/tunl.known_hosts)，暂未找到服务商公布的指纹供独立核对；公钥不符时不会通过该隧道。免费入口的实际会话上限未验证，不使用 Pinggy 的一小时倒计时。

### Pinggy SSH 退出码 255

`255` 是 SSH 的通用失败码，不单独指向 TCP 443 被封。先在报错设备的 PowerShell 检查 TCP 连接：

```powershell
Test-NetConnection free.pinggy.io -Port 443
```

`TcpTestSucceeded` 为 `False` 时，优先检查域名解析与网络，可换手机热点对比；为 `True` 仅代表 TCP 通，不代表 SSH 认证和转发成功。下列无转发命令可单独检查握手和主机密钥。它**不使用临时身份密钥**，所以看到 `known and matches the RSA host key` 后再出现 `Permission denied`，只说明这个诊断命令未认证，不代表 `npm run share` 的临时密钥被拒绝。

```powershell
ssh -v -F none -T -p 443 -o BatchMode=yes -o StrictHostKeyChecking=yes -o 'UserKnownHostsFile="./apps/server/src/pinggy.known_hosts"' -o GlobalKnownHostsFile=none -o VerifyHostKeyDNS=no -o HostKeyAlgorithms=rsa-sha2-512,rsa-sha2-256 -o UpdateHostKeys=no -o ForwardAgent=no -o PubkeyAuthentication=no -o ConnectTimeout=15 http@free.pinggy.io
```

若看到 `Connection timed out during banner exchange`，说明 TCP 已接通，但在收到服务端 SSH 版本标识之前超时，还没到主机密钥校验和认证。用同一设备切到手机热点，先重跑无转发命令作对比；不要用 `-R 443` 试图更改 SSH 连接端口，它改的是远端转发端口。

若报告找不到主机公钥文件，请重新获取完整项目。若服务方换钥或指纹不一致，分享会停止；先通过官方渠道核实新指纹，再更新项目公钥，不要关闭校验。对外转述报错时只贴错误摘要，勿贴包含本机路径、IP 或密钥信息的完整调试输出。

**仅观看模式**：在公网 HTTPS 首页创建房间，点击「共享屏幕」选择来源，再点「复制邀请」。保持分享者浏览器和终端运行。访客直接用浏览器打开邀请并输入昵称。两种模式重启后都要发送新邀请，旧邀请不会迁移。

SSH 隧道提供公开网页和 WSS 信令；视频、音频和已授权的键鼠不经过 HTTP 隧道，由 WebRTC 直连或经 TURN 中继。Host 直连本机信令，房间的批准和停止操作仅能从本机操作入口使用。临时隧道服务商仍能接触公开网页和信令，**不要用于敏感远程协助**；有此需求时使用可信的自管 HTTPS 入口。创建房间时可填写多个 STUN/TURN 媒体地址；留空时使用服务端默认地址。媒体连接始终直连优先，需要时再使用 TURN。房间网页和信令入口仍由 tunl.online / Pinggy 规则提供。浏览器共享可选「流畅」「高清」或「超清」，超清目标为 1080p30、最高约 6 Mbps；压力和带宽保护可能降低实际档位，播放器会显示实际应用档位。Windows Host 最高采集与编码 1920×1080、30 fps，所有访客接收同一固定编码流。

### 为临时分享启用 TURN 回退

准备一个两端浏览器都能访问、支持 coturn 共享密钥认证的公网 TURN 服务。可以使用符合该认证方式的托管服务，或在独立的公网主机上运行 [coturn Compose 示例](deploy/turn.compose.yml)。分享者的电脑无需公网 IP 或端口映射，访客仍可直接通过邀请链接加入。

在分享者的 PowerShell 中填入实际 TURN 地址，再按提示输入与 TURN 服务匹配的共享密钥。分享结束后，命令会恢复当前终端原有的 TURN 环境变量。

```powershell
& {
    $previousTurnUrls = $env:TURN_URLS
    $previousTurnSecret = $env:TURN_SECRET
    try {
        $env:TURN_SECRET = [System.Net.NetworkCredential]::new('', (Read-Host 'TURN 共享密钥' -AsSecureString)).Password
        $env:TURN_URLS = 'turn:turn.example.org:3478?transport=udp,turn:turn.example.org:3478?transport=tcp'
        npm run share
    } finally {
        $env:TURN_URLS = $previousTurnUrls
        $env:TURN_SECRET = $previousTurnSecret
    }
}
```

多个地址用逗号分隔。若 TURN 服务提供有效证书和 TLS 监听，可把它提供的 `turns:` 地址一并配置。服务端只在成员通过房间鉴权后下发有效期约一小时的凭证。通过启动器打开的本机大厅，会从当前用户目录恢复此前点击「保存到本机」的 STUN/TURN 配置；Windows 保存到 `%LOCALAPPDATA%\\MultiLive\\media-settings.json`，Linux/macOS 保存到 `$XDG_CONFIG_HOME/MultiLive/media-settings.json` 或 `~/.config/MultiLive/media-settings.json`。TURN 长期密钥以当前用户文件权限保存，不写入浏览器存储。清空地址并保存即可删除文件。公网临时入口和访客不会读取这份设置。通过公网 HTTPS 页面填写时，配置只存在当前房间服务端内存，不写入本机文件，也不会放进邀请链接或发给访客。

默认远控和仅观看模式都会尝试 WebRTC 直连，直连失败时可使用中继。若要强制中继做浏览器专项验证，使用仅观看模式，在创建房间前给公网首页加 `?ice=relay`；生成的邀请也会携带该参数。请让另一台设备使用不同网络入房，确认有画面，并在 `chrome://webrtc-internals` 或 `edge://webrtc-internals` 中核对选中的候选对包含 `relay`。验证后用普通链接创建房间，恢复直连优先。

## 构建 Windows 安装包

在 Windows x64 发布机上准备 Node.js 22.12+、npm、Go 1.24+ 和 [Inno Setup 7.0.2 或更新版本](https://jrsoftware.org/isdl.php)（含简体中文安装语言）。若编译器装在非标准位置，将 `INNO_SETUP_ISCC` 设置为 `ISCC.exe` 的绝对路径。构建端需要联网准备固定版本依赖；用户在安装时不需要下载运行时或安装开发工具。

在项目根目录先安装构建依赖：

```powershell
npm ci --ignore-scripts
```

只构建独立运行目录，不编译安装程序：

```powershell
npm run build:installer -- --stage-only
```

生成内部验收用的 `MultiLive-Setup.exe` 和 SHA-256：

```powershell
npm run build:installer -- --test-package
```

产物位于 `dist/windows/` 下本次构建的目录。测试版不附 FFmpeg 的完整对应源代码，不用于公开再分发。公开发行前应核对 FFmpeg 及静态链接库的对应源代码、构建脚本与其他第三方许可材料，用 `MULTILIVE_FFMPEG_SOURCE` 指定核对过的源代码归档绝对路径，再运行不带测试参数的 `npm run build:installer`。为公开发行签名后，应重新计算安装包的 SHA-256。

安装向导使用简体中文，始终显示「选择安装位置」。首次默认 `%LOCALAPPDATA%\Programs\MultiLive`，升级默认带出上次目录，仍可浏览或输入其他可写路径。升级换目录不会自动删除旧安装；需要移走旧版本时，先卸载旧版。安装完成后可从开始菜单启动 MultiLive，或通过 Windows「已安装的应用」卸载。安装程序不会替用户启动房间；启动 MultiLive 后仍须主动选择主屏、逐次批准远控。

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

浏览器自动化使用动态合成轨道，验证双向媒体、取消／切换来源、刷新和停止共享。另有 8 人场景验证四路动态缩略、同一观众两路 1080p、其他观众仍看缩略，以及第 9 人无法入房。

安装 Go 并运行 `npm run build` 后，可执行下面的专项测试。它用真实房间服务、两个浏览器会话和 Go Host 的 WebRTC，会验证批准后送达的键鼠包。画面和输入端均使用测试夹具。

```powershell
& { $env:PLAYWRIGHT_NATIVE = '1'; try { npm run test:browser -- tests/e2e/native-host.pw.ts } finally { Remove-Item Env:PLAYWRIGHT_NATIVE } }
```

### 部分设备收不到共享时

在出问题的观看端点画面上的「诊断」图标，也可以从房间页头打开「连接诊断」。展开对应成员的「媒体排查详情」，查看协商、候选交换、ICE 检查、视频包和编解码帧，以及播放器时间线。用「复制诊断摘要」分别从出问题的观看端与共享端复制，同一共享端再对照一台能正常观看的设备。点「重连画面」后，面板会保留本对端上一次重连前的摘要。

**定位 ICE 无响应**：在两端复制同一次连接的诊断摘要，展开「逐候选对 ICE 检查」，对照本端和对端的候选类型、协议、状态，以及「发出请求 / 收到响应」「收到请求 / 发出响应」四项计数。能对应到同一路径时，若对端未观测到请求，优先查去程；若对端已收到请求并发出响应，而本端未观测到响应，优先查回程。仅类型和协议相同不能证明是同一个候选对；字段「未知」、统计未报告或路径无法对应时，不据此判断方向。若已有响应但没有选定候选对，优先看候选对状态和 ICE 时间线。`701` 单独记在候选收集错误中，不能作为对端检查无响应的直接原因。

若 ICE 已连接，共享端发包在增长但观看端未收包，可对照两端媒体路径；若观看端收包在增长但解码帧持续不增长，再检查视频编码和播放器错误。

### 无公网环境时验证 TURN

中继测试会构建最新前端，在本机同源提供页面与信令。已安装 Playwright Chromium 后，可运行以下 PowerShell 命令，在 5174 上测试并保留正在运行的开发预览。省略 `PLAYWRIGHT_RELAY_PORT` 时，测试默认使用 5173。

```powershell
& { $env:PLAYWRIGHT_RELAY = '1'; $env:PLAYWRIGHT_RELAY_PORT = '5174'; try { npm run test:browser } finally { Remove-Item Env:PLAYWRIGHT_RELAY, Env:PLAYWRIGHT_RELAY_PORT } }
```

测试会启动一个只监听 `127.0.0.1` 的 UDP TURN 测试服务，使用本次生成的密钥，让两端都强制走中继。除了检查实际候选对和双向流量，还会在本机 UDP 转发中丢弃部分 RTP 媒体包，验证高清申请暂缓、已有画面仍在播放、丢包解除后恢复高清。这不是模拟 HTTP 限速，不需要公网、Docker 或 Go。此测试不验证生产 coturn、真实跨网、TCP/TLS 或原生选屏；仍需按[设计与验收](docs/superpowers/specs/2026-12-03-multi-live-design.md)执行人工测试。

五路共享验收还会记录第 5 位共享者的实际视频发送轨道数：未订阅时为 0、单人订阅后为 1、持续丢包保护时回到 0，恢复后重新变为 1。测试同时检查一条已固定的标准流仍在解码新帧、超额共享 ID 不变、未订阅的成员不会被自动拉入观看。

## 跨网部署与 TURN

1. 构建前端后运行 `npm start`。让 [HTTPS 反向代理示例](deploy/Caddyfile.example) 指向应用，生产环境把 `PUBLIC_ORIGINS` 设置为实际 HTTPS 源（含协议，无路径）；反代必须支持 WebSocket。应用默认监听 `127.0.0.1:3001`。
2. 在创建房间的「高级设置」中可以指定最多 4 个 STUN 和 4 个 TURN 地址。配置 TURN 地址时，同时填写与 coturn 的 `static-auth-secret` 匹配的 TURN 共享密钥；密钥经 HTTPS 提交给房间服务端，只保存在该房间内存中，浏览器和访客只收到成员专属的限时凭据。若房间未填写任何媒体地址，服务端使用 `STUN_URLS`、`TURN_URLS` 默认值；若配置了 TURN 地址但没有匹配密钥，房间无法创建。
3. 可参考 [coturn Compose 示例](deploy/turn.compose.yml)。Debian / Ubuntu 服务器可以使用 [一键安装脚本](deploy/install-coturn.sh)：`sudo bash deploy/install-coturn.sh`。脚本安装并启用 coturn、自动发现公网 IPv4（也可通过 `TURN_PUBLIC_IP` 指定）、生成随机共享密钥并限制配置权限；已有 `/etc/turnserver.conf` 会先备份。安装后按终端提示读取共享密钥。脚本不改防火墙；需在主机防火墙和云安全组放行 UDP/TCP 3478、UDP 49160–49200。若云主机存在公网映射地址，请指定映射后的公网 IPv4。默认只配置非 TLS TURN，不要填写 `turns:`。不要把密钥或服务器配置文件提交到代码库。
4. 两台设备分别使用不同的网络测试同一 HTTPS 邀请链接。普通页面允许直连或回退；在房主页面加 `?ice=relay` 后创建房间（生成的邀请也携带该参数），可强制两端只使用 TURN。通过 Chromium 的 `chrome://webrtc-internals`，或 Edge 的 `edge://webrtc-internals`，查看已选候选对和 `candidateType`，确认实际使用 `relay` 后再计为通过。页面能打开不代表 TURN 已通。

P2P 直连时对端可能看到彼此的网络地址；不要求注册不等于网络匿名。共享范围以浏览器选择为准。
