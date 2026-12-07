# 源码分享依赖准备：实施计划

对应 [设计规格](../specs/2026-12-07-source-share-bootstrap-design.md)。不涉及免安装包。

- [ ] 先添加启动模式、依赖复用、下载完整性和失败边界的自动化测试。使用测试替身和临时目录，不开启真实共享。
- [ ] 在 `apps/server/src/share-options.ts` 集中解析命令行，保持原有默认、仅观看、本机和自管模式。
- [ ] 新增 `scripts/share-bootstrap.ts`，只依赖 Node 内置模块及项目内无第三方依赖的模块。Windows x64 复用本机工具，缺失时使用 `scripts/share-tools.ts` 内的固定发布清单；在 `scripts/share-zip.ts` 中校验 ZIP 结构和路径，再用 Windows 自带的 tar 解压。工具和 Host 产物放入忽略的 `.multilive-cache/`，并发通过相邻暂存与原子发布避免半成品。
- [ ] 以锁文件准备 npm 依赖；按 Host 源码、模块文件及嵌入资源计算缓存键，缺失时构建。测试准备失败后不会执行后续命令。
- [ ] 将 `npm run share` 接到启动器，将工具路径只传入本次子进程。保留既有隧道、Host 本机确认和网页操作。更新 README。
- [ ] 运行 Node/Go 测试与构建。在允许的环境下单独实测工具下载和缓存复用；不启动公网入口，未覆盖项如实记录。
