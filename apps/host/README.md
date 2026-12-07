# Windows Host（预览）

用于有人值守的远程协助：Windows x64 主机无需打开公网房间网页，但要保持本机管理页开启；观众用浏览器观看并申请控制。仅支持非管理员交互桌面和主显示器，最高 1280×720、约 15 fps 的固定画质，无系统声音。不支持锁屏、无人值守或系统服务。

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

`npm run share` 默认通过 tunl.online 临时隧道创建远控房间，启动探针未通过时按规则重试，最终由 Pinggy 兜底。公网检查通过后在本机确认共享主屏；Host 就绪后复制终端输出的完整邀请。访客使用浏览器打开邀请，申请控制仍需本机批准。仅观看且不启动 Host 可用 `npm run share -- --view-only`。

只做本机测试时，显式使用：

```powershell
npm run share -- --remote-control
```

启动器会让本机确认共享主屏，成功后输出 `http://127.0.0.1:3001` 上的邀请（端口可通过 `API_PORT` 修改）。仅本机可访问，不会启动临时公网隧道。若 Host 报「桌面检查失败」，请看该行后面的原因：权限提升时改用普通终端；会话未活动或输入桌面不可用时，回到已登录、已解锁的 Windows 桌面。同机测试可用浏览器的独立配置文件观看，但不要批准控制同一台操作中的电脑；验证键鼠请使用第二台设备。

跨设备使用时，先把自管 HTTPS 反向代理配置到该端口，代理须支持 WebSocket 升级，并使用浏览器信任的证书。然后运行：

```powershell
npm run share -- --remote-control --origin https://meeting.example.org
```

将域名替换为你的可信入口。服务仅监听回环，不会代配代理、证书或防火墙。跨网无法 WebRTC 直连时，可按项目说明配置 `STUN_URLS`、`TURN_URLS` 和 `TURN_SECRET`。

## 加入另一个房间并共享

```powershell
& .\apps\host\bin\multilive-host.exe
```

按提示粘贴可信房间的邀请并在本机确认。目标站点必须是启用了 `REMOTE_CONTROL=1` 的兼容 MultiLive 服务，并以 HTTPS 访问；本机回环 HTTP 仅供开发。无需在被控电脑上运行另一套房间服务。要切换房间，先退出当前 Host，再用新邀请启动。

## 批准和停止

只有 Host 共享的画面才会显示「请求控制」。每次控制仍须在本机弹窗批准。Host 会用默认浏览器打开**本机共享管理页**；页面显示当前控制者，点「停止控制」会立即撤权但继续共享，点「停止共享」才会结束 Host 共享。`Ctrl+Alt+F10` 仍可急停控制，终端 `Ctrl+C` 仍可结束共享，控制者可用 `Esc` 退出。

管理页只监听本机独立端口，不通过公开房间或反向代理提供。请保持管理页打开；页面关闭或连接超时会撤销控制。手动停止或管理页断开撤权后，本次共享不再接收控制请求，重新启动 Host 后才能再次接受。锁屏、显示配置变化或授权超时也不会自动恢复授权。

主屏共享不隔离其他应用。临时隧道服务商可接触网页及信令，仅用于非敏感远程协助；其他场景应使用可信自管 HTTPS。不要打开敏感窗口，不要根据昵称判断身份，也不要将该功能作为无人值守接入。

## 验证范围

浏览器测试可用合成画面验证输入通道和退出流程，不会发送操作到 Windows 桌面。完整交付还需在两台真机确认编码、远端播放、DPI 坐标、停止和锁屏，以及跨网 TURN。Go 测试通过不等同于这些真机验收通过。

[规格](../../docs/superpowers/specs/2026-12-07-windows-remote-control-design.md) · [实施计划](../../docs/superpowers/plans/2026-12-07-windows-remote-control.md)
