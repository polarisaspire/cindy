# cindy-updater 高风险模块（红线）

> **读取时机**：修改自动更新服务或统一下载器传输/重试/超时逻辑之前
> **适用路径**：`apps/desktop/cindy-updater/**`、`apps/desktop/src/main/downloader/**`、`apps/desktop/src/main/update*.ts`

修改自动更新链路或下载器前必须先取得仓库维护者明确确认（#10938）。

- **自用 fork 更新源**：注入编译期 `CINDY_FORK_UPDATE_REPOSITORY` 时，应用更新清单与资产仅指向该仓库 GitHub Release、失败不回落官方源、禁用启动/空闲自动安装、保留显式确认与 SHA 校验且跨源补丁不复用（见 `apps/desktop/src/main/forkAppUpdateSource.ts` 与 [`../personal-desktop-builds.md`](../personal-desktop-builds.md)）。
