# Windows Host（预览）

Windows Host 用于有人值守的远程协助。使用 `npm run share` 时，分享者在本机的 MultiLive 房间页面发布主屏并处理控制申请，访客通过浏览器观看和申请。Host 默认在普通权限的 Windows x64 交互桌面运行，支持共享主显示器，采集与编码最高 1920×1080、30 fps，无系统声音。实际效果取决于显示器源分辨率、编码负载和网络上行；Host 使用单路固定编码，所有观看者接收同一视频流。不支持锁屏、无人值守或系统服务。

## 从源码构建

用 `npm run share` 创建房间时，启动器会自动准备 FFmpeg 和 Host，按需复用或下载 Go，不需要手动运行下面的构建命令。这些命令用于开发、测试或单独启动 Host。

准备 Go 1.24 或更新版本，以及支持 `gdigrab` 和 `libvpx` 的 Windows FFmpeg。在项目根目录运行：

```powershell
go -C .\apps\host test ./...
```

```powershell
go -C .\apps\host build -trimpath -o .\bin\multilive-host.exe .
```

将可信的 `ffmpeg.exe` 放在生成的 Host 旁边，或设置 `MULTILIVE_FFMPEG` 为该程序的绝对路径。使用已经构建好的 Host 不需要安装 Go。Host 不会下载编码器或通过 PATH 查找它。

## 创建房间并共享

`npm run share` 默认使用 tunl.online 临时隧道，探针未通过时按规则重试，最终由 Pinggy 兜底。公网检查通过后会在本机打开 MultiLive 大厅。用自己的昵称创建或加入房间，在「共享屏幕」中选择「本机主屏（可申请远控）」才会启动 Host，画面归在当前成员名下。从房间复制访客邀请。仅观看可用 `npm run share -- --view-only`。

默认使用普通权限，即使从管理员终端启动，Host 也会先尝试为当前桌面用户取得普通权限。若 Windows 没有提供普通 UAC 关联令牌，可以从普通终端重启，或在本机确认本次共享使用管理员权限。

只做本机测试时，显式使用：

```powershell
npm run share -- --remote-control
```

启动器打开本机操作入口。房间生成的访客邀请使用 `http://127.0.0.1:3001`（端口可通过 `API_PORT` 修改），仅本机可访问。若 Host 报「桌面检查失败」，请看该行后面的原因。会话未活动或输入桌面不可用时，回到已登录、已解锁的 Windows 桌面。验证真实键鼠时，请从第二台设备通过可信 HTTPS 入口加入。

跨设备使用时，先把自管 HTTPS 反向代理配置到该端口，代理须支持 WebSocket 升级，并使用浏览器信任的证书。然后运行：

```powershell
npm run share -- --remote-control --origin https://meeting.example.org
```

将域名替换为你的可信入口。服务仅监听回环，不会代配代理、证书或防火墙。跨网无法 WebRTC 直连时，可按项目说明配置 `STUN_URLS`、`TURN_URLS` 和 `TURN_SECRET`。

## 缺少普通 UAC 令牌时

管理员回退支持 tunl.online、Pinggy、显式本机和自管 HTTPS。安装版可右键 `MultiLive.exe`，选择「以管理员身份运行」，使用默认临时隧道；要指定 Pinggy，可在安装目录从管理员 PowerShell 运行：

```powershell
.\MultiLive.exe --provider pinggy
```

由启动器打开本机房间后，选择「本机主屏（可申请远控）」。仅当 Windows 明确没有提供普通 UAC 关联令牌时，页面才会显示管理员共享确认。确认在 60 秒内有效，只能使用一次；取消、断开或切换连接后需重新选择主屏。即使确认，仍先尝试普通权限；只有再次遇到相同错误才会使用进程已有的管理员权限，不会请求提权。

管理员共享会在本机房间标明权限，获批访客可以操作以管理员权限运行的应用，但仍需逐次批准。确认和批准都只能在本机房间完成。临时隧道服务商可接触公开网页和信令；敏感远程协助请用可信自管 HTTPS。停止共享后不会自动恢复，不支持锁屏、UAC 安全桌面、后台服务和无人值守。

## 加入另一个房间并共享

```powershell
& .\apps\host\bin\multilive-host.exe
```

按提示粘贴可信房间的邀请并在本机确认。目标站点必须是启用了 `REMOTE_CONTROL=1` 的兼容 MultiLive 服务，并以 HTTPS 访问；本机回环 HTTP 仅供开发。无需在被控电脑上运行另一套房间服务。要切换房间，先退出当前 Host，再用新邀请启动。

## 批准和停止

使用启动器时，访客对本机主屏申请控制，分享者在自己的房间页面点「允许」或「拒绝」。点「停止控制」撤销当前键鼠权限，访客仍可重新申请。点「停止共享」结束这路画面和控制。关闭本机房间页面也会结束这路共享。终端 `Ctrl+C` 关闭服务和隧道，分享者可用 `Ctrl+Alt+F10` 急停并停用本次共享的远控，控制者可用 `Esc` 放弃控制。急停后，重新共享主屏即可接受申请。

直接运行 Host 可执行文件加入其他房间时，仍在 Windows 弹窗批准，并通过独立回环管理页停止。独立模式下，管理页断开或手动急停后须重启 Host 才能再次接受控制申请。锁屏、显示配置变化或授权超时会撤销当前权限。

主屏共享不隔离其他应用。临时隧道服务商可接触网页及信令，仅用于非敏感远程协助；其他场景应使用可信自管 HTTPS。不要打开敏感窗口，不要根据昵称判断身份，也不要将该功能作为无人值守接入。

## 验证范围

浏览器测试可用合成画面验证输入通道和退出流程，不会发送操作到 Windows 桌面。完整交付还需在两台真机确认编码、远端播放、DPI 坐标、停止和锁屏，以及跨网 TURN。Go 测试通过不等同于这些真机验收通过。

[规格](../../docs/superpowers/specs/2026-12-07-windows-remote-control-design.md) · [实施计划](../../docs/superpowers/plans/2026-12-07-windows-remote-control.md)
