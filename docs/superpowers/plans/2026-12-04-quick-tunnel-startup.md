# Quick Tunnel 启动隔离实施计划

依据：[启动设计](../specs/2026-12-04-quick-tunnel-startup-design.md)。不更改媒体链路，不启动真实公网隧道。

## 1. 先覆盖失败场景

- `apps/server/src/quick-tunnel.test.ts`：以模拟子进程和真实临时目录检查显式配置、两条日志顺序、地址未登记、取消、进程退出及清理；模拟 JSON 日志和 CLI 文本分配错误，确保明确的 429 不被有界日志覆盖。
- `apps/server/src/public-share.test.ts`：检查公网健康超时单独报告，留住已有 429 唯一重试、取消与鉴权测试。
- 先单独运行这两组测试，确认新行为在旧实现上失败。

## 2. 实现子进程与阶段处理

- `apps/server/src/quick-tunnel.ts`：创建一次性临时配置、用显式参数启动，关闭后清理；启动时解析 JSON 的 `message` / `error`，记录已分配和已登记状态，保留 stdout/stderr 中 CLI 的明确分配失败文本。分别显示分配和登记失败，避免泄露结构化日志字段。
- `apps/server/src/public-share.ts`：保留公网健康探针；单独报告公网健康超时，不重试。保留每次 60 秒启动预算、429 冷却 60 秒重试一次、既有关闭顺序与本机 API。
- `README.md`：说明配置隔离、就绪条件与失败提示；明确该变动不控制云端的地址分配。

## 3. 验证

重新运行聚焦测试，然后运行 `npm test` 与 `npm run build`。检查启动失败、正常关闭、取消、限流后重试的资源清理和是否意外公布地址。
