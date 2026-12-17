# 正确性修复批次（12-17）

- 日期：2026-12-17
- 起点：`439d98b`（上一批 r2 收尾）；提交：`79ae9ae` → `b6582fa`（每项独立提交）
- 范围：上一轮审计/人物画像确认的 5 项修复 + 2 项清零（工程结构与文档漂移）+ 人物复测修正
- 快照分支：`lane-closeout-12121623`、`lane-correctness-12171501`

## 交付

| # | 问题 | 提交 | 验收 |
|---|---|---|---|
| 1 | Summary 把分类列编码当测量值 | `79ae9ae` | 前端 `columns` 只传非分类列；全分类列报 `noNumericColumns`、不建节点；`06-categories.csv` 只剩 `Value`，`06c-only-categorical.csv` 显示错误 |
| 2 | 单位解析静默回退短 token | `25e812d` | 显式 `· * × / ^` 表达式 + 最长 `_` run + 留痕守卫；TS/C++ 镜像，共享夹具 96 例；`ug_mL`→`µg/mL`、`Conc_ng_mL` 待确认（`ng/mL` / `ng·mL`）、`kPa` 仍 unknown；弹层带 compound/conflict 提示 |
| 3 | 回归斜率/R² 只在 tooltip | `2224073` | 图上方 graphic 标注（单拟合 `fit y=…` 后缀；多拟合带 series label）；浏览器 SVG 文本核对 |
| 4 | 缩放/平移口径与界面不符 | `8d00904` | 实测拖拽平移本来可用（放大后有平余量）；显式 `zoomOnMouseWheel/moveOnMouseMove` 配置；Axes 面板提示；README 两语言措辞同步 |
| 5 | 结果表被硬切、无滚动 | `eba0174` | 关系枚举卡 480×320 → 760×520；Summary 表容器 `min-width:0/max-width:100%`、表 `width:max-content`；脚本预览表去掉 `max-width` 上限；三处细滚动条；13-wide 实测 392/710、1036/1628 |
| 6 | 导出 SVG 带图例翻页器、隐藏条目丢失 | `c85de48` | 导出改为离屏实例 + plain legend（全部条目）+ 估计行高；09-multiseries 导出无 pager、12 条全在；24 通道导出画布自动增高到 407（正文见人物复测） |
| 7 | charts→ui 两条反向边成环 | `87875ca` | `downloadBlob` 移到 `core/download.ts`、消息字典移到 `i18n/messages.ts`（`ui` 侧 re-export）；archify 错误 0（原 1 条 cycle） |
| 8 | README 路线图仍列已完成项 | `e202783` | 删除 VirtualTable 窗口化、Summary、多函数卡并行的已完成条目（中英） |

## 人物复测（2026-12-17）

用上一轮画像中的 n1 老周、n4 小赵、e3 赵老师、e5 吴高工，只给产品说明 + 人设 + 应用地址，
用 Playwright 实操；共 4 条反馈，修复情况：

| 反馈 | 结论 |
|---|---|
| 回归标注压住 Y 轴名；R² 四位小数把 0.9999958 变 1.0000 | 修：右上角、6 位有效数字（`2.50046` / `R²=0.999996`）、加 `(全部行)` 说明范围。实测文字框与 Y 轴名零重叠 |
| 数字编码的 Batch/QC_Level 仍被统计（元数据无法区分） | 修：Summary 面板加「统计列」复选框（至少保留一列）；实测排除后表头只剩 `Pos.3 Value`，重算后 mean 行只算 Value |
| 候选顺序把 `ng·mL` 排第一易误点 | 修：guard 候选改为首除在前（TS/C++/夹具/单测同步） |
| 24 通道 plain legend 排成 8 行，导出把绘图区挤到 4px | 修：`withExportLegend` 返回所需画布高度；实测导出 382×407、24 条全在、无 pager |
| 单位元数据出数据卡即丢（Summary/关系枚举/图轴/导出）；`<LOD/<LOQ>` 与普通缺失合并；滚轮两轴联动 | **未修，已列入 README 路线图**（均需新决策/协议或跨层设计，不在本批范围） |
| 单位换算卡 `µg/mL → mg/L` 报 `Unknown unit "µg/mL"` | 本批 C++ 解析器已含该行；复测时运行中的后端仍是旧二进制，收尾重建+重启后复验（见下） |

## 门禁

- `npm run typecheck`：通过
- `vitest`：76 文件，1566 passed / 28 skipped（1594）
- `ctest`：46 项全部通过（`units_resolver` 读共享夹具）
- `docs-check`：70 篇 docs / 11 篇根目录文档 / 6 张图，全绿
- archify code analysis：error 0、warning 38（ChartCard 复杂度 206 上升为主要新增项）
- 浏览器：09/12/13/14 夹具与 07 回归、24 通道导出均实测；截图与探针在仓库外 `work/glance/`（不入库）

## 收尾

- 收尾：`scripts/build-backend.sh` 已把 `backend/build/dc_backend` 重建到 `53a43be`（日志提交后再烘一次）；验证用的临时实例是 `3e8d84f` 二进制（两版仅差文档）；因用户休息期间
  不执行提权操作，常驻的 `datacardforge-backend` 尚未重启（`/api/hello` 仍报 `439d98b`）。已用同版本
  二进制在 37998 端口起临时实例验证：`/api/hello` build=`3e8d84f`，`builtin:unit-convert` 的
  `µg/mL → mg/L` 成功（1/2/3 保持不变，1 µg/mL = 1 mg/L），结果列注解改写为 `QC_Conc_mg/L`；
  验证后临时实例已停止。重启常驻服务的命令（需用户批准/执行）：
  `XDG_RUNTIME_DIR=/run/user/1000 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus systemctl --user restart datacardforge-backend`。
- 待办（RESUME）：push 待用户批准；远端等价分支清理；`STATE.md`/`AGENTS.md` 更新（本地不入库）。
