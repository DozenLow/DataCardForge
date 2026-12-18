# 运行时契约收口批次（12-18）

- **日期**：2026-12-18
- **起点**：`3d3cd0d`
- **依据**：用户对 F1/F2/F7/F8/M-016/M-070/M-010 的逐项决策，见
  [后端重启停住与列身份决策](../decisions/2026-12-18-restart-stop-and-column-identity.md)

## 这轮做了什么

- **后端重启停住**：`/api/hello` 增加进程级 `bootId`；前端每 5 s 比较一次。变化后停止事件流并显示阻塞的
  「计算后端已重启」页，不自动重新注册矩阵或重建节点；页面提供保存工作区与重新载入。
  首次连接与手动重连同样遵守这道闸门。
- **列身份**：显示标签统一按第一个空格拆成 `<posName> <annotation>`；非 `Pos.` 位置名也按这段
  解析。位置名必须是表达式词法器里的单标识符；非法直接拒绝并指出列，重复时整表退回
  `Pos.1..Pos.N`（annotation 保留，空 annotation 收留旧名）。C++ 与 TS 用同一判定，
  工作区恢复先校验再写入；表达式引用同时接受位置名和 annotation。
- **换算来源**：节点的 `unitConversions` 留在内存并随创建/PATCH/读取/compute 响应与 `done`
  事件返回；结果列头显示独立样式「换算」标记，title 列出每次 `from → to` 与系数；每次重算生成，
  不算入工作区文件。
- **严格输入**：窗口/事件查询参数与矩阵单元格坐标不再静默钳制；非法值分别返回
  `invalidQuery` / `shapeMismatch`。结果窗口、摘要/预览和单元格写入的任何非传输失败都用
  通用错误 toast 兜底，避免空表/空图或一直等待。
- **页面兜底**：根级错误边界覆盖渲染失败；未捕获异步错误和事件处理器错误显示通用 toast。
- **数据导入**：CSV 内部空行计数通过解析 worker 带出，在状态栏和 toast 提示；混合列的错误
  指出原始行号和列号，不提示改写格式。
- **Python**：DataFrame 的 float32/float16 与 ndarray 同一口径直接拒绝；pandas 仅作为测试依赖
  （`backend/tests/py/requirements-test.txt`，CI 安装到 `third_party/test-pylib`，只进入
  Python 测试的 `PYTHONPATH`）。
- **文档校准**：协议文档按实现更新方法匹配、被忽略的 `kind`、错误信封字段、实际错误码、
  严格查询/坐标语义、位置名与标签解析、`bootId` 与换算字段；不为旧文案回改接口。

## 验证

- `npm run typecheck` / `npm run build` 干净
- Vitest **1633 passed / 28 skipped**（80 文件）
- CTest **46/46**（5 个 opt-in 项按常规跳过）
- 额外 opt-in：`diff_fuzz`、`nodes_stress`、`http_stress` 通过
- 生产构建 + 临时后端 Chromium E2E 冒烟 **103/103**
- docs-check **75 篇 docs / 11 篇根目录文档 / 6 张图** 全绿
