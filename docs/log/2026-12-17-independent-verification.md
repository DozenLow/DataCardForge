# 独立跨模型验证与修正（12-17 第二轮）

- 日期：2026-12-17
- 起点：`05b58d2`（正确性批次收尾，13 个提交之后，工作树干净）
- 手段：跨模型独立子代理（DeepSeek Flash 代码审计、Qwen3.8 Flash 黑盒 QA、Mai Code 2
  测试/文档审计、DeepSeek Flash 画像 e4 周工盲测）；主代理同时在干净环境重跑门禁、
  archify、生产构建与 E2E 冒烟。
- 原则：审计/QA 子代理用独立上下文，明令在形成判断前不读上一轮探针、批次日志、STATE 与
  `work/CONSOLIDATED.md`；图像盲测只读 README、人设与 CSV。它们看到的是同一份代码与真实 UI。

## 修掉的问题

| 来源 | 问题 | 修复 |
|---|---|---|
| DeepSeek 审计 | TS `toLowerCase` 折希腊字母（Ω→ω）而 C++ `foldAscii` 不折，`Impedance_ω` / `x_µΕ` 两端结论不同 | TS 改 ASCII-only `foldCase`；C++ 注释同步；夹具加 `x_Ω`/`x_ω`/`Impedance_kΩ`/`kω`/`x_µε`/`x_µΕ` 等 7 例（96→103） |
| DeepSeek 审计 | 括号与留痕守卫冲突时 `Conc_mg_mL (mg/L)` 静默取括号 `mg/L`，而守卫读法差 1000 倍 | 两侧均改为：括号等于守卫候选则确认；否则返回守卫两读法 + 括号读法的 ambiguous；夹具 + 单测候选序 |
| DeepSeek 审计 | 24 个中文图例名在 760px 宽下被估成 4 行、实际 5 行，导出时首行图例压到坐标轴 | 估宽区分东亚宽字符（1em）与拉丁（0.65em）；断言 `grid.bottom >= 129` 的新单测 |
| DeepSeek 审计 | 导出改为重建 option 后，实时通过图例点隐藏的系列在导出件里又出现 | 导出时从实时实例复制 `legend.selected`；浏览器实测 2 系列藏 1 条后导出 path 39→35 |
| DeepSeek 审计 | 组合图（2 个回归面板）不显示拟合标注（B5 只在单图路径生效） | `buildComposedOption` 逐面板输出拟合统计；新增组合回归测试 |
| DeepSeek 审计 + Mai Code | Summary 列复选在 annotation 重复/仅大小写不同时一次选中多列；后端 `wanted` 也按小写合并 | 前端 `summaryColumnKeys` 对冲突键改用 posName；后端每个请求名先按 posName 精确匹配、否则按 annotation；两侧新增单测 |
| Mai Code | 拟合精度/`all rows`、缩放提示、滚动布局缺少可失败的自动化断言 | 加：拟合 6 位精度与范围文案断言；Axes 弹层缩放提示/Reset 的 DOM 用例；`layoutAffordances.test.ts` 直接断言 styles.css 的滚动/粘性/换行契约 |
| Mai Code | README 仍写 1453/20/32 ctest（实际 1566/28/46），端到端 102（实际 103） | 中英 README 的徽章、状态段、工具表、测试命令全部更新到当前门禁 |
| 画像 e4 | `Speed_[r/min]` / `转速_r/min` 明确声明却静默无单位（rpm 在册但无 r/min 别名） | 方括号与尾部 token 先查注册拼写；`rpm` 增 `r/min` 拼写；两端夹具各加一例（103→105，另 2 例来自冲突/折叠补充，最终 107） |
| 画像 e4 | 缺测时标注 `(all rows)` 会读成“10 行全用了”，实际 n=9 跳过 1 行 | 文案改为 `(all valid points)` / `全部有效点`，i18n 键改为 `chart.fitRange`，测试重命名 |
| 画像 e4 | Summary 横滚后 `Statistic` 角头跟着滚走，变量表头压到行标签上 | 角头 sticky left + z-index 3，行标签 z-index 2；浏览器实测 scrollLeft=400 后角头与行标签仍在 x=36 |
| 画像 e4 / QA | vtable 视口与 Summary/Script 预览的滚动条几乎看不见；Summary 滚完难对列 | `.vtable__viewport` 同样加细滚动条样式（此前只做了另外两处，提交说明写错）；浏览器复验 |
| 黑盒 QA | 默认 560px 宽图卡的 Export 按钮被 body 裁剪，正常点击超时 | `.chart-card__toolbar` 允许换行；Export 从卡片右缘外回到卡内（x=1062..1123，卡右缘 1256），普通 click 可打开导出菜单 |
| 黑盒 QA（误报） | “关系枚举卡表头不跟 body 横向滚动” | 实测表头用 `translateX(-scrollLeft)` 同步：scrollLeft=300 时表头整体左移 300px；不需要修改 |
| 黑盒 QA（设计保留） | 实时图例仍分页（12 条只露 3 条、24 条只露 8 条） | 实时图例保持滚动分页；本批的缺陷是导出件画了分页器并丢失隐藏条目，导出已改为普通图例全展示。该差异列入本次验收记录 |

## 验证

- 单测：`npx tsc --noEmit` 通过；Vitest **1586 passed / 28 skipped（77 文件）**（新增 20 个用例：单位夹具 11、图表 4、Summary 列键 1、Axes 弹层 1、布局契约 4 等；以最终运行输出为准）
- C++：`ctest --test-dir backend/build` **46/46**；`dc_units_test` 107 例、`dc_nodes_test` 含新的 summary 重复列用例
- 生产构建 + E2E 冒烟：`npm run build` 成功；在「临时新后端 37998 + preview 5200」上 `node scripts/smoke.mjs` **103/103 PASS**
- 临时后端实测（不重启常驻服务）：`/api/hello` 指向新二进制；`QC_Conc_ug_mL` 的单位换算卡 `µg/mL → mg/L` 成功（10.1/10.2/10.3，结果列改写为 `QC_Conc_mg/L`）；`Batch`/`batch` 重名列在 Summary 里取消 `Pos.1 Batch` 后只剩 `Pos.2 batch` 与 `Value`
- 浏览器：单位芯片（r/min、rpm、Ω、µε、冲突读法）、导出保留图例隐藏、Summary 粘性角头、图表卡片 Export 可达，均为 Playwright 实测
- docs-check 全绿（新增本日志后 71 篇 docs / 11 篇根目录文档 / 6 张图）；zero-special-case clean

## 仍然存在的问题（已知，不静默）

1. **单位元数据传播**：单位只在数据卡上；Summary 表头/CSV、关系枚举结果、图轴（x 轴与散点 y 轴）、导出 SVG
   仍退回原始列名，待确认的 `?` 也会消失。这是 README 路线图里的跨层功能（关系枚举结果还涉及量纲代数，
   属明确不做），不是本批回归。
2. **`<LOD`/`<LOQ` 删失数据**：仍与普通缺失合并为 NaN，Summary 只算检出值且不标注删失；在路线图。
3. **按轴独立缩放**：滚轮仍同时缩 X/Y；在路线图。
4. **单字母单位的歧义策略**（`Mass_g` 会问一次）：按 units-v1 决策保留，工作区/全局预确认可关掉提示。
5. **图卡标题与导出文件名取首个来源列**：多系列时标题仍似单列（badge 有 `N × M points`）。低优先，未改。
6. 实时图例分页（见上）是交互设计，不是导出缺陷；如果未来要求“屏幕上不经翻页看全所有系列”，需另立决策
   （会与绘图区高度冲突，或需要图例区域独立滚动）。

## 收尾

- 本轮改动全部在 `05b58d2` 之上；逐项提交见 git log（英文 conventional commits，每项独立）。
- 常驻 `datacardforge-backend` 仍是旧二进制（439d98b）：用户休息期间未执行提权重启；临时端口验证已完成。
  重启命令与核对方式同 `docs/log/2026-12-17-correctness-batch.md`。
