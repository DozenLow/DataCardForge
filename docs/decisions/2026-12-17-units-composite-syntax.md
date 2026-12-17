# 2026-12-17 单位解析：显式算符语法、跨端对齐与留痕守卫（审计第一批）

## 背景
`work/units/A-现状审计.md`（2026-12-04）在 36 条真实仪器表头上实测：15 条 recognized 里 **10 条量纲读错**
（`QC_Conc_ug_mL` → `mL`、`Flow_rate_mL_min` → `min`、`Cond_W_mK` → `mK`），且解析器"退一个 token
而不留痕"——它试过更长的 run，放弃了，却仍自信地报短 token。另外前端（TS）与后端（C++）对同一表头给出
不同答案（G5：两边的后缀循环起点差一格，`N_m` 在 TS 是 ambiguous、在 C++ 是 `N·m`）。单位是派生元数据，
被轴标签、换算卡、漂移告警三个消费方读取，错单位不会报错也不会显示异常——属于"静默给出看似合理的结果"。

## 决定（路线甲：只改解析与内容表，不做量纲代数）
1. **显式算符才算乘除**：单位槽内认 `·`/`*`/`×`（乘）、`/`（至多一个）、`^n`/上标（幂，表达式内还允许裸整数
   `m2`）。`_` 只作词界；无算符的连写按注册表行解释。带算符的 run 按算符解析，**不**做操作符折叠
   （否则 `m·s` 会被折叠成 `m_s` 而命中 `m/s`）。括号槽与表达式内单字母按精确拼写解析（`m/s` 是米每秒）；
   后缀 token 仍保留单字母歧义（`sensor_a`）。
2. **整名含下划线的注册拼写可作 run**（`N_m`、`mm_s`、`kwh_m2`）；无下划线、无括号的整名仍不是单位槽
   （`kPa`、`ph`、`month` 保持 unknown）。此前 TS 与 C++ 循环起点不一致，现以本规则统一。
3. **留痕守卫（G2）**：最长的 run 被放弃、且其中含 ≥2 个单位记号时（`Conc_ng_mL` 的 `ng_mL`，
   `Flow_rate_mL_min` 的 `mL_min`），不落回短 token，返回 ambiguous，候选为整段 read 的两种读法
   （首除其余 `ng/mL` 在前、全乘 `ng·mL` 在后；顺序见 2026-12-17 补记），`token` = 整个 run，
   span 覆盖整个 run；`hint: compound`。
4. **括号与后缀冲突（C）**：两处都 recognized 且单位不同（`压力_MPa (bar)`）→ ambiguous，
   候选 `[后缀读法, 括号读法]`；同单位不冲突，括号优先。
5. **注册表内容增补（R2，不改契约）**：`µg/mL`（质量浓度，可换算，拼写含 `ug/mL`、`ug_ml`）、`mAh`、
   `mAU`（仅标签）、`mAU·s`（仅标签）、`ng`（克前缀补 `n`）、`Ω`/`kΩ`（电阻量纲）。既有 51 条共享
   fixture 的 state/unit/token/candidates 保持不变。
6. **`candidateByUnit` 支持确认带算符的候选**：输入含算符时按表达式解析，命中注册行给该行元数据，
   否则给仅标签的 canonical 串（如 `ng/mL`）。不带算符的拼写（`um`）仍不是 canonical 单元 id。

## 规范打印
乘用 `·` 无空格；`/` 只除法且分母一个因子时打印 `A/B²`；多于一个分母因子打印 `W·m⁻¹·K⁻¹`；
指数 −1/2/3 用上标，其余 `^n`。解析结果若能按因子（排序、合并指数）命中注册行，输出该行的 canonical 串
（`mg·L⁻¹` → `mg/L`，`N·m` → `N·m`）。

## 不做 / 仍待第二批
- 不做量纲代数（units-v1 §五不变）；未注册的复合单位只作 label-only，换算卡拒绝（`unitNotScalar`）。
- 第二批（未做）：G1 换算前必须用户确认、G3 展示已换算列的痕迹、G4 自动档走确认且关闭后恢复旧节点。

## 验收
- 共享 `web/tests/fixtures/units/parse.json` 由 51 例扩到 96 例；TS `units.test.ts` 与 C++ `units_resolver`
  同读这份 fixture，全绿。
- 单位相关 vitest 全部通过；`ctest` 全绿；真实浏览器用带分类/单位的 CSV 走 Data 卡确认弹层验证。
- 审计语料 36 条中：`QC_Conc_ug_mL` → `µg/mL`（R2 行）、`Area_mAU_s` → `mAU·s`（label-only）、
  `PM25_ug_m3` → `µg/m³`、`Conc_ng_mL`/`Flow_rate_mL_min`/`Cond_W_mK`/`Energy_J_mol` → ambiguous 两读法、
  `RT_min`/`WindSpeed_m_s`/`Torque_N_m`/`solar_wm2`/`vibration_mm_s` 不变。

## 2026-12-17 补记：候选顺序改为「首除」在前

单位换算卡的实测确认链路已通（`µg/mL → mg/L`），但人物画像复测指出：浓度、流速、电导率这类
列名里的 `_` run，日常读法几乎都是除法（`ng/mL`、`mL/min`、`W/mK`、`mAh/g`）。原来的
候选顺序把全乘读法放第一位，弹层里习惯性点第一个就会选错（虽只是 label，仍会写进确认记忆）。
本次把 guard 候选顺序改为 **首除在前、全乘在后**，两侧（TS/C++）与共享夹具同步；两种读法
仍然都列出，仍不自动确认。

## 2026-12-17 二次补记：跨端一致性、括号冲突与 `r/min`

独立跨模型审计与画像复测又抓到四处同类问题，均已用共享夹具钉住（96 → 107 例）：

1. **大小写折叠只认 ASCII**：TS 侧原先用 `String.prototype.toLowerCase`，会把 `Ω` 折成 `ω`、
   希腊大写折成小写；C++ `foldAscii` 只折 A–Z，`x_ω` / `x_µΕ` 在两端分别 recognized / unknown。
   现在 TS 也用 `foldCase`（仅 A–Z），非 ASCII 单位符号必须原样匹配；夹具加 `x_Ω`、`x_ω`、
   `Impedance_kΩ`、`Impedance_kω`、`x_µε`、`x_µΕ` 等对照例。
2. **括号与留痕守卫冲突不再静默取括号**：`Conc_mg_mL (mg/L)` 以前直接认 `mg/L`，而留痕候选是
   `mg/mL` / `mg·mL`（差 1000 倍）。现在括号若等于某个守卫候选则确认该读法；否则三条读法一起
   返回 ambiguous（hint `conflict`），TS/C++ 同步。
3. **注册拼写优先于复合解析**：方括号内容先查注册拼写（与尾部 token 路径一致），再拆原子。
   `rpm` 行增加 `r/min` 拼写，`Speed_[r/min]` 与 `转速_r/min` 都识别为 `rpm`；`r/min` 作为
   换算目标仍不在注册表，换算卡只列出 `rpm`。
4. 说明：注册表拼写含算符（如 `r/min`、`µg/mL`）时，方括号与尾部 token 走拼写直接命中；
   显式表达式仍按原子解析。第二批 G1/G3/G4 仍未做。

## 2026-12-18 补记：方括号路径也必须先过歧义表

二次审计发现两处方括号读法回归：

1. 方括号内容直接查注册拼写（为 `[r/min]` 加的快速路径）绕过了语义歧义表：`Velocity_[ms]` 变成
   自信的毫秒，而 `ms` 同时是 `ms` 与 `m/s` 的拼写；`length_[mm]` 同理（毫米/毫摩尔）。
   `EXACT` 拼写表是 first-wins，直查必然静默选一个。现在方括号 token 若在 `AMBIGUOUS_TOKENS`
   （`ms`/`mm`/`mw`/`ph`，仅 ASCII 大小写折叠）里，就跳过直查、走表达式解析，返回 ambiguous。
2. 方括号自身有多个读法时（`Conc_mg_mL (Mpa)`），上一版只返回括号的候选而丢掉留痕守卫的
   `mg/mL`/`mg·mL`。现在把守卫候选与括号候选合并去重，以 conflict ambiguous 返回。

共享夹具加 `Velocity_[ms]`、`length_[mm]`、`Conc_mg_mL (Mpa)` 三例（107 → 110），TS/C++ 同读。
