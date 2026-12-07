# Windows Host 实施计划

规格：[Windows 远控设计](../specs/2026-12-07-windows-remote-control-design.md)。在 `feat/windows-remote-control` 分支验证。现有基线：`npm test` 100 项通过。

| 任务 | 文件和改法 | 验证 |
| --- | --- | --- |
| Windows 媒体 | `apps/host/internal/capture`：探测主显示器，启动显式指定的本机 FFmpeg，用 gdigrab 采集，实时 VP8 编码并有界读取 IVF。`apps/host/internal/session`：建立房间 WebSocket 和 Pion 对端，仅向订阅者发视频，并如实回复固定质量。 | Go IVF 边界、会话、Pion 媒体协商测试；浏览器实际接收媒体。 |
| 能力与定向信令 | `packages/protocol/src/index.ts`：新增分享范围和 `control_*` 消息。`apps/server/src/server.ts`：在 `REMOTE_CONTROL=1` 的可信入口允许原生入房，绑定当前成员连接、共享和请求；不通过 HTTP 执行输入。 | `apps/server/src/server.test.ts`：普通成员不可标记能力，过期、跨共享或跨连接不可申请。 |
| Host 启动入口 | `apps/server/src/share-cli.ts`、`remote-share.ts`：远控模式不开放临时 SSH 隧道，启动固定路径的 Host、通过标准输入传入启动会话。`apps/host/cmd` 或模块入口：独立模式从本机交互读取外部邀请。 | 测试邀请解析、预留 Host 会话、启动参数和生命周期；浏览器加入可信入口。 |
| 本机执行 | `apps/host/internal/control`：短期、按精确 Scope 绑定的授权；本机显示批准窗口。受限输入类型、严格序号、心跳超时和已按住输入释放；Windows 使用当前交互桌面。 | Go 假 Sink 测试未获权输入、跨会话、过期及撤销。真机验证本机停止和源切换。 |
| 观看方 | `apps/web/src/peer.ts`、`room.ts`、`features/room/RemoteControl.tsx`：接收 Host DataChannel，只在目标画面采集鼠标键盘；请求 UI 不授予本地系统权限。 | 播放器映射单测；Playwright 使用模拟 Host 验证页面参与交互和结束。 |
| 收尾 | `README.md`：记录 Host 构建与运行、FFmpeg 信任来源、HTTPS/WSS、TURN 和未验真机边界。 | `npm run build`、`npm test`、`go test ./...`、集成浏览器验证。未运行的验证如实记录。 |

Windows 首版固定主显示器，采集前显式本机确认。不自动切换其他显示器、启动项或后台会话。依赖 FFmpeg 的原生编码器使用者可用指定路径，之后可放在 Host 发行目录配套分发；不默认从网络下载安装执行文件。
