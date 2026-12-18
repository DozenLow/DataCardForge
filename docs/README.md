# docs/ — 设计记录（Obsidian vault）

[English](README.en.md) | 中文

本目录是项目的**设计记录**，记录"为什么"和"想过的路"。三个入口，各管一件事：

| 想知道 | 去哪 |
|---|---|
| **是什么、怎么用** | 仓库根 [`README.md`](../README.md) / [`README.zh-CN.md`](../README.zh-CN.md) |
| **现在在哪、下次开工先验什么** | 仓库根 `STATE.md`——唯一权威；文档与代码不同步时以它为准 |
| **为什么这样、放弃了什么** | 本目录 |

- **本目录最后校对**：2026-11-25（校对时的 HEAD 见 `STATE.md`）
- 权属、数据来源与 AI 使用说明：[`PROVENANCE.md`](../PROVENANCE.md)

> 打开方式（可选）：Obsidian → "Open folder as vault" → 选择本 `docs/` 目录。

## 怎么读

- **5 分钟**：[项目演进史](history.md) §1（一句话）+ §2（决策流向图）
- **半小时**：再加 §4「四个时代」，然后按需读下面决策记录里带 ← 的三篇
- **要动手改**：先读 [`history.md`](history.md) §5 四条螺旋线、§6 教训清单，再读 `architecture/` 的规范
- **想复现坑**：`log/` 按日期、`lessons/` 按主题、`audits/` 按一次完整审查

## 导航

- [CI 测试执行清单](ci-testing.md) — 哪些测试每个 PR 都跑，哪些按需跑，去哪查实际执行结果。

- 🧭 **项目演进史**（`history.md`）— 把决策/日志/踩坑/审计按因果链串成一条历史：四个时代、四条螺旋线、教训清单与现状
  - [项目演进史（DataCardForge）](history.md) · [EN](history.en.md) ← **先读这篇再进各分册**
- 📌 **决策记录**（`decisions/`）— 已经拍板、影响后续的方向性结论
  - [后端重启停住、列身份与严格输入](decisions/2026-12-18-restart-stop-and-column-identity.md) ← 🔒 **最新**：进程换代只停住不重绑；位置名单标识符、重名整表 `Pos.N`；换算来源在列头可见且不落盘
  - [T2（浏览器 WASM SIMD worker）不做：余量由后端 + 可见降级承担](decisions/2026-11-28-t2-wasm-not-doing.md) ← 🔒 **最新**：三层只兑现两层（T1 展示 / T3 原生后端），跨层夹具继续强制
  - [架构页发布：生成页不入库，缺席时干净缺席](decisions/2026-12-12-architecture-pages-local-only.md) ← 🔒 **最新**：`/architecture/` 双场景语义冻结；公网路由未接、另行决策
  - [单位解析：显式算符语法、跨端对齐与留痕守卫](decisions/2026-12-17-units-composite-syntax.md) ← 🔒 **最新**：`_` 只作词界；留痕守卫把 `ug_mL → mL` 变成两读法待确认；第二批 G1/G3/G4 未做
  - [200 MB 单文件导入档位：上限 256 MiB + 浏览器预检](decisions/2026-11-27-200m-import-tier.md) ← 后端与浏览器已合入；GB 级暂缓见[日志](log/2026-11-27-gb-scale.md)；公网上传口 2026-12-12 已放行
  - [缺测记号按缺失读](decisions/2026-11-25-missing-value-markers.md) ← 🔒 **最新**：空、`nan`、`NA`、`N/A`、`ND`、`<LOD`、`<LOQ`、`-`、`—` 一律读成 `NaN`；`inf` 与真文本不动
  - [绘图卡阶段 1：隐藏后端分析节点 + 分类元数据](decisions/2026-11-25-chart-stage1-analysis.md) ← 🔒 **最新**：9 类图型内补齐 8 层；新数值计算留后端，文本 group 只作元数据，DCM2 不变
  - [并行波调度器：就绪队列 + 脚本进程泳道](decisions/2026-11-22-parallel-wave-scheduler.md) ← 🔒 **最新**：上游一完成即开算、不等无关慢卡；脚本子进程并发封顶四、排队可取消；客户端契约零改动
  - [高等数学与统计函数（advanced-math.v1）](decisions/2026-11-23-advanced-math-statistics.md) ← 🧪 实验态、默认关闭：自适应 Simpson/DERIV 级联+折点闸/Excel 统计口径/预算与 oracle 清单；2026-11-23 review 修复轮后口径冻结修订
  - [UI 端口术语规范：row/col 严格留给矩阵，卡上列表项一律称端口](decisions/2026-11-20-ui-port-terminology.md) ← 🔒 输出端口=一整张矩阵；类名 `__row*`→`__port*` 重构落地
  - [卡片多输入与右键拖接线：端口是变量、来源是附件；右键语义单一权威](decisions/2026-11-20-card-multi-input-and-wire-gesture.md) ← 🔒 一卡 N 口各接不同上游（契约零改动），标题栏右键拖接线、原生右键全屏蔽
  - [单位感知阶梯与三档策略：P3 提示与公式输出单位](decisions/2026-11-19-units-awareness-p3-and-formula-output.md) ← 🧭 方向已拍板；**L1/L2 已实施**、L3 无限期搁置：推断阶梯 × 严格/自动/自由三档，卡>工作区>全局 作用域
  - [单位 v1：列元数据、三态识别、组级确认、显式换算](decisions/2026-11-18-units-v1.md) ← **已实施 P1+P2**：单位是派生元数据，数值永不自动改写；＋2026-11-23 增补（km/h 双端、换算卡显示修复）
  - [阻塞闸门：冻结传播、告警、红框标出节点（计算错误不算阻塞）](decisions/2026-11-17-blocking-gate.md) ← 停下来但保留一切状态，原因消失自动恢复
  - [脚本卡的自动运行：clean 成功一次后与公式卡同频](decisions/2026-11-17-script-autorun.md) ← **最新：首次手点，之后随数据自动重算**
  - [防抖属于用户操作：全工作区一个 200ms 结算](decisions/2026-11-17-operation-settle.md) ← 删除每卡各自的 250/500/600ms
  - [工作区信任：按文件哈希记录、逐脚本确认、绑定本机环境](decisions/2026-11-17-workspace-trust.md) ← 未确认的脚本不跑，自动运行的前置闸门
  - [连线端点落在输入/输出小卡片：端口优先、缺端口回退朝向卡边](decisions/2026-11-17-port-anchored-connections.md) ← 脚本卡三栏后，线从端口行的高度进出
  - [Python 脚本卡：卡是函数、注入是名字绑定、输出先声明](decisions/2026-11-15-python-script-card.md) ← 算法完备性的 O(1) 逃生舱；阶段 1 已合入，K 个输出全部可接线
  - [回归卡改名「关系枚举」——选列变成端口绑定，列头带上 X : Y](decisions/2026-10-31-relation-enum-card.md) ← 卡片能选列了，表格横向滚动对齐也修了
  - [数据卡换文件/切文件都是数据变更：下游自动跟随](decisions/2026-10-31-file-replacement.md) ← 保存的工作区可以当模板复用
  - [结果默认只显示前 100 行；稠密帧携带整表形状](decisions/2026-10-29-result-preview.md) ← 大结果不再整包下传
  - [连线端点落在卡片中心：单条三次贝塞尔 + 流动虚线](decisions/2026-10-29-connection-center-anchors.md) ← 连线指向与数据流向一致
  - [引擎层性能门禁：12 个用例、p50×3 预算、1.3× 回归护栏](decisions/2026-10-29-perf-gate.md) ← 把「变慢了」变成可执行的数字
  - [函数卡输出是可绑定的数据源：派生矩阵走「回退查询 + 补绑」](decisions/2026-10-28-function-card-output-binding.md) ← 「No result yet」的根因
  - [表达式列引用语法：名称可写、能带限定、全角可用](decisions/2026-10-28-expression-reference-syntax.md) ← 公式卡对带表头文件恢复可用
  - [连线是完整的依赖可视化：边带 portId，端点落端口](decisions/2026-10-28-port-level-connections.md) ← 同日
  - [摘要（`builtin:summary`）v1——统计量目录、惰性求值、数字归后端](decisions/2026-10-27-summary-builtin.md) ← 第一个惰性签名；目录即行序
  - [函数卡的三个契约：列数锁定、参数归签名、单列端口](decisions/2026-10-27-card-contracts.md) ← 函数卡实现期把三处含糊定死
  - [卡片数据结构 v2（依赖升为信封一等公民，函数卡 = 单节点 K 输出）](decisions/2026-10-26-card-schema-v2.md) ← **已实施**，函数卡的地基
  - [画布改为无边界平面（平移，不含缩放）](decisions/2026-10-21-infinite-canvas.md) ← **当前视图模型**：工作流不再被一屏限制
  - [后端持有数据与计算，浏览器退化为纯交互界面](decisions/2026-10-17-backend-owns-compute.md) ← 当前分层裁定
  - [兜底原则（最大余量）](decisions/2026-10-15-max-headroom-principle.md) ← **核心架构原则**（分层表已被 10-17 决策修订，契约仍有效）
  - [彻底移除 Qt 实现（不再保留为参照）](decisions/2026-10-15-qt-implementation-removed.md) ← **当前仓库形态**
  - [前端选型定为 Web（React + Vite + TypeScript）](decisions/2026-10-14-frontend-web-chosen.md) ← **当前前端方案**
  - [图表库保持 ECharts，补齐统计图型](decisions/2026-10-14-chart-library-audit.md) ← 统计图型与矢量导出审计
  - [后端先行，前端搁置](decisions/2026-08-07-backend-first-frontend-paused.md)（"前端搁置"已被上面取代；"后端先行"被 10-17 决策复活并扩展）
  - [连线从属原则](decisions/2026-08-07-connection-subordination.md)
- 📐 **规范**（`architecture/`）— 已定稿、实现必须服从的契约（改代码前先改这里）
  - [后端协议 v1](architecture/backend-protocol-v1.md) · [EN](architecture/backend-protocol-v1.en.md) ← 后端计算的传输/资源/错误/夹具契约；端点与帧格式以本文为准
  - [端口语义 v1](architecture/port-semantics-v1.md) · [EN](architecture/port-semantics-v1.en.md) ← 端口的身份、绑定与跨层语义契约
- ⚖️ **架构权衡**（`architecture/`）— 历史对比文档，结论多已被决策追记取代；想理解"为什么不选另一头"时再读
  - [前端选型：ImGui vs Web](architecture/frontend-imgui-vs-web.md) · [EN](architecture/frontend-imgui-vs-web.en.md)（✅ 已收敛 → 选 Web，见 10-14 决策；对比表仍可复用）
- 📊 **审计**（`audits/`）— 一次性对抗式审查的完整记录，含缺陷编号与复验结论
  - [2026-10-15 UI/图表缺陷审计](audits/2026-10-15-ui-chart-defect-audit.md) ← 首轮 34 项 + 第二轮 11 项，含逐条复验
- 🕳️ **踩坑记录**（`lessons/`）— 实测中遇到的坑与规避方法
  - [ImPlot v1.1 API 大改](lessons/implot-v1.1-api.md)
  - [ImGui Docking 下 PushStyleColor 的坑](lessons/imgui-docking-pushstylecolor.md)
- 🧾 **任务书**（`tasks/`）— 一次会话可完成的执行切片：前置条件、契约红线、验收命令
  - [卡片多输入 + 右键拖接线（D0/M1/G1/M2/G2/G3；G4 延后）](tasks/2026-11-20-multi-input-wire-gesture.md) ← 🚧 待开工（D0 已定稿）
  - [单位 L2（白名单继承+自动换算档；做完即停，L3 搁置）](tasks/2026-11-19-units-l2.md) ← ✅ 已合入（be46d58/2b3036d）；做完即停，L3 搁置
  - [单位 L1（作用域骨架+显式输出单位+漂移提示）](tasks/2026-11-19-units-l1.md) ← ✅ 已合入（d4d9454/be5c4f9/750af78）
  - [单位 v1（P1 识别/确认/轴单位 · P2 换算卡 · P3 提示）](tasks/2026-11-18-units-v1.md) ← P1+P2 已合入；P3 并入[单位感知阶梯](decisions/2026-11-19-units-awareness-p3-and-formula-output.md)
  - [摘要面板 P2（前端）](tasks/2026-10-29-summary-p2-panel.md) ← ✅ 已合入（2026-10-31）
- 🗃 **样本数据**（`sampleData/`）— 合成数据，供演示与手工验证；生成脚本可复现
  - [`1.txt`](sampleData/1.txt) · [`2.txt`](sampleData/2.txt) · [`generate_matrix.py`](sampleData/generate_matrix.py)
- 🖼 **图**（`diagrams/`）— 所有示意图的 SVG 与交互页，见下节[图](#图diagrams)
- 📅 **开发日志**（`log/`）— 按日期记录进展（**最新 2026-12-18**）
  - [2026-12-18 运行时契约收口批次](log/2026-12-18-runtime-contracts.md)（后端重启停住、列身份与重复回退、换算来源标记、严格输入、页面兜底、CSV 空行提示、float32 拒收与测试 pandas）
  - [2026-12-18 低风险缺陷修复批次](log/2026-12-18-bugfix-batch.md)（图表大列白屏、JSON/数字解析、静态文件上限、CSV 空行、GET 节点字段、取消唤醒、UI 状态清理与导出/工具链；架构级项另列）
  - [2026-12-18 独立复核续轮](log/2026-12-18-followup.md)（DeepSeek/Qwen/Mai Code + n2 盲测：方括号歧义/守卫合并、Export All Charts、成对图 Y 轴单位、DCM2 名称校验、CSS 行距；框架质疑只记录）
  - [2026-12-17 正确性批次](log/2026-12-17-correctness-batch.md)（分类列/单位/拟合标注/缩放/表滚动/导出图例 + 人物复测修正；待重启部署）
  - [2026-12-17 独立跨模型验证](log/2026-12-17-independent-verification.md)（DeepSeek/Qwen/Mai Code 审计与黑盒 QA + e4 画像：单位折叠/括号冲突/r/min、导出图例选择保留与 CJK 宽度、组合拟合标注、Summary 重复列、粘性角头、工具栏换行；待重启部署）
  - [2026-11-27 GB 级摄入暂缓](log/2026-11-27-gb-scale.md)（断点已核对：V8 字符墙、~27× 内存放大、整包缓冲；重启方向=本地直读优先）
  - [2026-11-25 绘图卡阶段 1](log/2026-11-25-chart-stage1.md)（8 层 + 后端拟合/滤波：矢量注释、拼版、场图、因子、小 n、诊断与测试闸门）
  - [2026-11-24](log/2026-11-24.md)（排查确认 19 条修复：计算/协议/单位/前端状态与导出链）
  - [2026-11-22](log/2026-11-22.md)（一波重算拓扑序修复：BFS 距离≠求值序 · 不等长菱形读旧数 · waveOrder Kahn + 回归用例）
  - [2026-11-04](log/2026-11-04.md)（docs 重整：字符画改 SVG + 交互页 · 导航与事实回填 · docs-check 进 CI）
  - [2026-10-31](log/2026-10-31.md)（数据卡换文件落地：换数据自动跟随 · 409 顺序问题 · closeAllCards 释放后端）
  - [2026-10-28](log/2026-10-28.md)（用户报障两句 → 三个真缺陷：指针捕获吞 click · 带表头列没有可用的列名 · 公式区被结果表挤成 0）
  - [2026-10-27](log/2026-10-27.md)（函数卡从规格到能跑：v2 落地 · 重指向确认 · 列数契约 · 结果可绘图/可链式）
  - [2026-10-21](log/2026-10-21.md)（阶段 3：公式卡计算权威切到后端 · 差分 fuzz 门禁 · 画布改为无边界平面）
  - [2026-10-17](log/2026-10-17.md)（后端持有计算拍板 + 工具链核实 + 阶段 0：决策/协议/跨层夹具）
  - [2026-10-15](log/2026-10-15.md)（仓库治理 + 移除 Qt + 修复 A/B/D/E/F）
  - [2026-10-14](log/2026-10-14.md)（前端定为 Web + `web/` 实现落地）
  - [2026-08-07](log/2026-08-07.md)

## 图（`diagrams/`）

- [决策流向](diagrams/decision-flow.zh.svg) ← `history.md` §2
- [端口投影关系](diagrams/port-projection.zh.svg) ← `architecture/port-semantics-v1.md`
- [当前架构](diagrams/architecture.zh.svg) ← 根 README 的「架构」一节用同一张图
- 交互版：[`interactive.html`](diagrams/interactive.html)——点选阶段/组件看它当时的判断与出处，可切中英与主题。
  **它是阅读增件，不是权威内容**；`file://` 直接打开会退化成静态图（点选需要 http）。

新增图请照做：

1. **一律 SVG**，不用 ASCII 字符画——字符画靠等宽对齐，换字体或窄屏就散架。
2. **中英成对**：`X.zh.svg` 是原版，`X.en.svg` 是译文；正文按语言各自引用。
3. **自描述**：带 `viewBox`、`<title>`、`<desc>`；颜色走 CSS 变量（`var(--x, #fallback)`）并在
   `@media (prefers-color-scheme: dark)` 里给深色值——GitHub / Obsidian 用 `<img>` 引用也能自适应。
4. **纯 SVG**：不引外部字体与脚本，文字用 `<text>`（可选中、可检索），不用 `<foreignObject>`。
5. **正文给图注与出处**：图只承载结构，论证仍在正文；图不能替代决策记录。
6. **校验**：`python3 scripts/docs-check.py` 检查导航覆盖、死链、字符画残留、图无孤儿、中英配对、SVG 合法性。

## 重要约定

1. **三个入口各有分工**：是什么 → 根 `README.zh-CN.md`；现在在哪 → `STATE.md`；为什么 → 本目录。冲突时按此顺序。
2. **先用户视角，再技术方案**：任何架构讨论都先从"用户怎么想"出发，技术分析居后（[决策背景](decisions/2026-08-07-backend-first-frontend-paused.md)）。
3. 所有决策记录应包含：背景 → 选项 → 结论 → 关联模块 → 未来影响。
4. **只写可公开的内容**：设计记录面向读者。`private/` 是本机私有目录（被 `.gitignore` 排除），**不随仓库发布**，也不要从公开文档链接它。
5. **行为规则的出处**：Qt 实现已于 2026-10-15 从工作区删除（见[决策](decisions/2026-10-15-qt-implementation-removed.md)），
   此前"文档须指明对应 `src/widgets/` 文件"的约定随之废止——连线几何、红蓝灰配色、关闭保护等规则的
   **唯一权威定义是 TypeScript 源码与其测试**。历史文档中残留的 C++ 文件名不再指向可打开的文件，
   只作为"这条规则从哪来"的出处标注保留。
6. **历史不改写**：决策与日志记的是"当时怎么想"。要更新结论，就在原处加注并指向新文档，别把旧判断改成新判断。
7. **代号就地可解**：正文里的编号与代号（A/B/C 方案、T1/T2/T3、P0/P2…）要么在本篇定义，要么就地加一句注解；
   已退役的代号不再复用。判断标准：一年后只看到这一句的人，能不能懂。
8. **措辞中立**：陈述事实、机制、证据与代价，不写评价与自我叙述——不用「最贵 / 最关键 / 显然 / 其实 / 正是」这类词，
   不用第一人称（「我们当时以为」改为「当时的判断是」），不写「讽刺 / 绕了一圈」这类评论。引用用户原话时保留原文，不改写。

## 语言策略

- **规范文档双语**：`docs/README.md`、`architecture/` 三份、`history.md` 都提供英文版——中文是 `X.md`，
  英文是同目录的 `X.en.md`，两份内容一一对应，**以中文为原始版本**；两者冲突时以 `X.md` 为准，并请顺手修掉 `X.en.md`。
- **图双语**：`X.zh.svg` / `X.en.svg`；交互页 `interactive.html` 在一页内切换语言，不再单独出 `.en.html`。
- **历史记录只有中文**：`decisions/`、`log/`、`lessons/`、`audits/`、`tasks/` 记录的是"当时那天怎么想的"，
  回溯翻译不增值，因此不提供英文版；需要时按篇再译。
- **新增文档的要求**：新的规范类文档必须同时给出 `X.en.md`；新的决策/日志不需要；新的图必须给出 `.en.svg`。
- **根目录产品文档用另一套命名**：英文 `README.md` / `CONTRIBUTING.md` / `SECURITY.md` / `CHANGELOG.md`，
  中文 `README.zh-CN.md` 等（后缀是 `.zh-CN.md`，与这里的 `.en.md` 方向相反）。
