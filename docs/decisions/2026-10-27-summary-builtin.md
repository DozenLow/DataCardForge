# 决策：摘要（`builtin:summary`）v1 —— 统计量目录、惰性求值、数字归后端

- **结论**：新增惰性签名 `builtin:summary`——创建只登记形状，不计算；唯一触发是
  `POST /api/nodes/{id}/compute`。行 = 固定顺序的统计量目录（12 项），列 = 输入变量。
- **日期**：2026-10-27
- **状态**：✅ 已实施（P1：后端能力 + 跨层夹具；前端面板 P2、统计对账 P3 另案）
- **标签**：`#架构 #函数卡 #签名 #统计 #惰性求值`
- **配套文档**：[端口语义规格 v1](../architecture/port-semantics-v1.md)、
  [后端协议 v1](../architecture/backend-protocol-v1.md)、
  [卡片数据结构 v2](./2026-10-26-card-schema-v2.md)、[函数卡的三个契约](./2026-10-27-card-contracts.md)
- **基线**：本决策实施前打过一次本地分支快照作为回滚点（快照名不入库）。

## 核心表述

> 摘要 = 统计量目录 × 输入变量。每一行是一条统计量（身份是目录里的 id），每一列是输入
> 表的一个变量（身份、标签都继承源列）。算术只有一处实现（表达式引擎），本能力只是把
> 目录里的 id 映射成表达式，再排成一张表。
>
> 它是第一个惰性签名：创建只登记形状，不计算；唯一触发是
> `POST /api/nodes/{id}/compute`。未请求（`notRequested`）与上游已变（`upstreamChanged`）
> 用同一个 `dirty` 态 + `reason` 字段区分——不新增第五态。

## 一、统计量目录（statistic catalog）

目录的顺序即输出行顺序，id 是稳定身份（发布后永不改名、永不复用，规则同 `portId`）。
表在 `backend/src/signature.cpp` 的 `summaryStatCatalog()`，`params.stats` 只能从这个目录里
筛子集，不能重排——行的身份一旦取决于用户输入顺序，"第几行是什么"就退化成位置依赖，
与本仓库锁定的 `portId` 规则直接冲突。

| 行 | id | 口径 |
|---|---|---|
| 1 | `n` | 有限值个数（NaN 与 ±Inf 都不计） |
| 2 | `nan` | 只数 NaN（±Inf 不计） |
| 3 | `mean` | 有限值均值（n=0 ⇒ NaN） |
| 4 | `sd` | 样本标准差，ddof = n−1；n=1 ⇒ 0；n=0 ⇒ NaN |
| 5 | `var` | 与 `stats.ts variance()` 同原语 `ss/(n−1)`（= sd²，与 `sd*sd` 可能差 1 ulp） |
| 6 | `min` | 有限值最小值（n=0 ⇒ NaN） |
| 7 | `q1` | `QUANTILE(A, 0.25)`，R-7 线性插值 |
| 8 | `median` | `QUANTILE(A, 0.5)` |
| 9 | `q3` | `QUANTILE(A, 0.75)` |
| 10 | `max` | 有限值最大值（n=0 ⇒ NaN） |
| 11 | `iqr` | `q3 − q1` |
| 12 | `sem` | `sd/√n`；n<2 ⇒ 0 |

R-7 的定义与 `web/src/core/stats.ts:81` 的 `quantile()` 逐位一致：`pos=(n−1)·q`、
`lower=floor(pos)`、`fraction=pos−lower`、在 `data[lower]` 与 `data[upper]` 之间线性插值；
q 越界按参考实现 clamp 到 [0,1]，q 非有限 ⇒ NaN（参考实现会算出 `data[NaN] → undefined`，
本侧显式挡掉，两侧都由 `xlayer` 夹具钉住）。

## 二、为什么 `nan` 不把 ±Inf 一起数

±Inf 与 NaN 是不同的数据缺陷（除零 vs 0/0），混成一个数就再也分不出来。目录保持 12 项、
`nan` 只数 NaN，代价是"只有 ±Inf 的列"呈现为 `n=0, nan=0, 其余 NaN`——这一条明示为已知缺口
（见 §七），不静默处理。加第 13 项 `inf` 是一次目录成员变更，按 §七 的流程走。

## 三、输出形状与行身份

- K = 1：一个输出表。K 由签名固定，统计量个数不参与 K。
- 行数 = 选中目录项个数（默认 12），列数 = 选中输入变量个数。两者都是数据（与
  `builtin:expression-columns` 的"列数随表达式个数变、K 恒为 1"同一条逻辑）。
- 行身份靠隐含顺序：传输层没有行标签通道（`Matrix` 只有列 `annotation`，DCM1 帧的
  `names` 只装列标签）。行 `i` ⇔ 目录第 `i` 项，由本文件 + 夹具的逐值比对共同守卫
  （顺序错位则数值对不上，`ctest card_fixtures` 变红）。
- 列标签原样继承源列的 `(posName, annotation)`：有表头的源列 → 标签仍是 `Pos.1 A`；
  无表头的源列 → 标签是 `Pos.7`，不发明 A/B/…/BA 这类字母名（字母在第 27 列之后既说不清
  位置也说不清顺序，而 `Pos.N` 无上限且与装载器一致）。代价：输出矩阵的 `posName` 表示
  "源矩阵的第 N 列"，不是"本矩阵的第 N 列"——本仓库没有任何逻辑依赖 `posName` 的本矩阵序号
  （它只被 `Matrix::label()` 用来拼显示标签，而 DCM1 帧传的就是 label）。

## 四、惰性求值：签名属性，单一触发入口

摘要可能是全仓开销最大的一次计算（宽表 × 12 项），用户改一下参数不该立刻付代价；而"创建即算"
的既有签名不能跟着改（`builtin:expression-columns` / `builtin:linear-regression` 的行为是
v2 已发布契约）。因此惰性是签名属性 `explicitCompute`，经 `GET /api/signatures` 的
`compute: "auto" | "explicit"` 对外宣告。

状态机（四态不变）：

| 事件 | 结果 | `reason` |
|---|---|---|
| 创建 | `dirty`，结果矩阵空 | `notRequested` |
| `POST /api/nodes/{id}/compute` | `computing → done` | — |
| 上游矩阵/节点变化 | `dirty`，结果矩阵清空 | `upstreamChanged` |
| `PATCH` 参数/连线 | `dirty`，结果矩阵清空 | `definitionChanged` |
| 求值失败 | `error`，结果清空（既有规则） | — |

规则与理由：

- 唯一触发入口 `POST /api/nodes/{id}/compute`。塞进 `GET .../result`、复用 `PATCH`、
  新增 `/api/summary` 旁路都在 §六 否决。
- 过期即清空，不是"保留旧数 + 状态标志"：`dirty` 的含义必须是"这里的数字不描述现在的输入"，
  与 error 路径同一条规则（审计：下游读到旧数却显示 done）。
- 不新增第五态：`dirty` 已经表示"数字不新鲜"，灯的语义（灰/黄/绿/红）不该为一类原因分叉。
  `reason` 是纯增量字段，旧客户端忽略即可；`POST /api/nodes` 与 `GET /api/nodes/{id}` 在
  `state == "dirty"` 时携带它。
- 用户原因优先：`notRequested` 与 `definitionChanged` 不会被后续的上游变化覆盖——"你还没
  让我算"和"你刚改了参数"是用户需要看到的行动，`upstreamChanged` 是事件。
- 下游不评估：待重算节点的下游被标脏（`upstreamChanged`）而不是拿空矩阵去算——"还没算"
  不是"数据坏了"，后者会让用户去修不存在的问题。

## 五、参数（`params`，不属于数据流）

| 参数 | 形态 | 默认 | 非法 |
|---|---|---|---|
| `stats` | `string[]`，目录 id | 全目录 | 目录外 id / 非数组 / 空数组 ⇒ `badSignatureParams{name}` |
| `columns` | `string[]`，按 `posName` 优先、`annotation` 次之大小写不敏感匹配（见 §十一） | 全部列 | 未知名 ⇒ `unknownColumn{name}`；空数组 ⇒ `badSignatureParams{name:"columns"}` |

- `params.columns: []` 视为错误而非"0 列空表"：0 列矩阵在下游绑不上（端口解析直接
  `unknownColumn`），与其让错误在下游伪装成"输入缺失"，不如在源头拒绝。
- 端口 `src` 声明为矩阵（整表）。若客户端把它绑成 `mode:"cell"`（只绑一列），摘要就是"单变量
  摘要"——接受，这是语义的退化情形，不算错误。

## 六、被否决的方案

| 方案 | 否决理由 |
|---|---|
| 复用 `builtin:expression-columns`（把 12 个表达式塞进一张宽表） | 那张表的列是"每个表达式一列"，语义是"逐行计算"；摘要的列是"每个变量一列"、行是统计量，两者是转置关系，塞进去要么污染宽表语义，要么让 K 随统计量个数变（违反 K 由签名固定）。而且它没有惰性：每次建卡都会算。 |
| 前端计算 | 违反[后端持有计算](./2026-10-17-backend-owns-compute.md)：数字归后端。同一个统计量两份实现必然漂移，而漂移只能靠长期差分测试维持——本决策把"唯一实现"作为前提。 |
| `GET .../result?compute=1` 隐式触发 | 读路径带副作用；重连、长轮询、恢复工作区都会读它。 |
| `PATCH` 兼作触发 | "改定义"与"要求计算"是两个意图，压成一条消息会让"改完参数就自动付钱"变成默认。 |
| 新增第五态 `notRequested` | 灯的语义分叉；`dirty + reason` 已足够表达，且纯增量。 |
| 行标签进 DCM1 帧 | 协议级改动（`Matrix`、`matrix_store`、`window`、前端解码、既有 `matrix.v1.json` 夹具），本片不含；若 P2 证实不可接受，另开决策。 |
| 字母列名（A/B/…/AA/BA） | 第 27 列之后既不能表达位置也不能表达顺序；与装载器的 `Pos.N` 约定冲突。 |

## 七、已知缺口（明示，不是静默）

1. 行标签不可传输：行身份只有"目录顺序"一条腿，P2 直接渲染目录 id 原文（不做
   `formula.row.<id>` 那层 i18n）。
2. ~~`columns` 重名列取首个匹配~~：原记录与实现不符——`params.columns:["A"]` 实际会选中
   所有名为 `A`（含仅大小写不同）的列；单列寻址用 `posName`，见 §十一。
3. 矩阵模式的 `QUANTILE` 无定义（与 `MOV`/`EMA` 同类的既有缺口：矩阵模式下落到恒等）。
   摘要走列模式，不受影响。
4. 签名参数元数据未宣告：`/api/signatures` 目前不描述 `params` 的形状；P2 需要表单时
   三条签名一起补（届时属参数元数据变更，不是新签名）。
5. `STD` 的 n=0 行为在本片内被修正为 NaN：原本 `n ≤ 1 ⇒ 0`，与口径表（n=0 ⇒ NaN）和
   `stats.ts stdDev()`（n=0 ⇒ NaN）都不符。修正后 n=1 仍为 0。此变更由
   `xlayer` 夹具的 `sem-over-std-is-one-over-sqrt-n` 与摘要卡片夹具的空列表用例共同守卫。
6. ±Inf 不单列（见 §二）。

## 八、与会改变这些决定的信号

- 需要按变量分组/多表联合的摘要 → `columns` 语义升级，可能要 `params.groupBy`。
- P2 证实"隐含行序"不可用（例如需要导出带行名的 CSV）→ 行标签进协议，走新决策。
- 出现需要自定义顺序的产品诉求 → `stats` 从"筛选"升级为"排序 + 筛选"，届时行身份必须
  改为参数携带，且 §一 的"顺序即身份"作废。
- 摘要足够贵以至于需要进度/取消 → 接 `traits.progress` / `/cancel`（既有契约，不用改协议）。

## 九、2026-12-17 补记：分类列不参与摘要

分类列的数值是前端产生的 0..k−1 编码（标签元数据只在前端），后端看不出它们不是测量值。
此前面板缺省不传 `columns`，后端按"全部列"统计，`Batch`/`QC_Level`/`Result` 的编码均值
会被当作测量结果打印（`Result mean=0.1` 看似不良率）。修复：**前端**在创建/改参数时把
`columns` 显式限定为非分类列（键=annotation，缺省 posName；与 §六 同一匹配规则）；全部
列都是分类列时不创建节点，面板显示「没有可统计的数值列」。协议与后端零改动，`columns`
语义（缺省=全部）不变。

## 十、2026-12-17 补记：统计列可显式排除

人物画像复测指出：批号、QC 等级常以数字编码出现（`Batch` = 101, 102, …；`QC_Level` = 1, 2），
列元数据里它们和测量值一样是数值列，§九 的分类列过滤拦不住。面板新增**统计列**复选框
（前端状态，`SummaryPanelEntry.columns`，`null` = 全部非分类列）：用户可把这类标识显式排除；
选中的键按源矩阵顺序传给既有 `params.columns`，不改变协议/后端语义，至少保留一列。
默认行为与 §九 相同（全部非分类列），第一次计算后即可调整；切换列与切换统计量一样使
节点变 `dirty`（`definitionChanged`），面板清空结果等「重算」。数值编码列仍不是分类列——
图表、函数卡里它依旧是数值，真正的「显式分类标记」是另一项未做的能力。

## 十一、2026-12-17 补记：列键用一个唯一名字，重名用 posName 消歧

独立审计指出 §十 的统计列复选在 annotation 重复（或仅大小写不同、或与另一列 posName 相同）时
会一次选中多列，后端 `wanted` 集合按小写合并，前端 Set 也只有一个键。修复分两端：

- **后端**（`backend/src/summary.cpp`）：对每个请求名，先找 `posName` 大小写不敏感相等的列，
  命中则只选这些列；否则再按「annotation，空则 posName」匹配，命中所有同名列。输出仍按输入
  顺序、每列最多一次。发送 `"A"` 仍选择所有 annotation 为 `A` 的列；发送 `"Pos.2"` 只选择
  第 2 列。未知名仍是 `unknownColumn`。
- **前端**（`summaryColumnKeys`，`workspaceStore.ts` / `SummaryPanel.tsx`）：每列默认键 = annotation
  （空则 posName）；若该键与另一列的键相同（忽略 ASCII 大小写）或等于任一列的 posName，该列改用
  posName。无冲突的列仍发送 annotation，既有工作区与 §六 的写法不变。面板复选框和
  `params.columns` 使用同一组键。
- **测试**：`workspaceStore.test.ts` 的 Batch/batch/Value 用例断言首选键为 `Pos.1, Pos.2, Value`
  并能只排除一列；`nodes_test.cpp` 用 `positions` 请求只返回目标列，用 annotation 请求仍返回
  两列。协议形状、`stats` 语义与摘要数值口径均未变。
