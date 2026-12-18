# 低风险缺陷修复批次（12-18）

- 日期：2026-12-18（北京时间）
- 起点：`c5c6303`；本轮提交范围见 `git log c5c6303..HEAD`
- 依据：`work/qwen4-tests-20261218/TEST_REPORT.md` 与后续探针；只动局部、可测试的缺陷，架构与契约选择另列。

## 修掉的缺陷

| 领域 | 发现 | 修复 |
|---|---|---|
| 绘图 | 12.5 万值以上，violin/boxplot 的 bounds 与 scatter/regression 拟合线用整列做 `Math.min/max(...values)`，未捕获 `RangeError` 让整个 React 树白屏 | 改用逐值 min/max 统计；130k 行回归测试覆盖四种图 |
| 输入解析 | JSON 的 `\u` 经 `strtoul` 接受符号、空格和非十六进制后缀；表达式数字接受多个小数点（`1.2.3` 被静默读成 1.2） | 严格校验 4 位十六进制；TS/C++ 两套词法器最多消费一个小数点；共享夹具加 2 例 |
| 数据边界 | 静态文件上限在 `file_size` 快照后读完整流，文件并发增长可越过 64 MiB；CSV 解析器删掉所有单格空行而非仅尾部空行 | 读取时按块封顶；只修剪尾部空行，中间空行作为缺失值保留 |
| 事件/节点 | `GET /api/nodes/{id}` 缺 `resultMatrixIds` 与 `signatureId`；`cancelRun` 不持 lane 锁就 `notify_all`，有丢唤醒窗口 | GET 补字段并加 HTTP 断言；先持 `scriptLaneMu_` 设置取消标志再通知 |
| 准确度 | `pearson` 的零方差守卫看整列而非配对子集；accuracy 的 MOV/EMA 子串扫描把 `[SOMEMA(A)]` 当函数调用 | 用实际配对样本判断；要求函数名前是 token 边界 |
| UI 状态 | 单位设置对话框关闭后草稿残留；ContextMenu 两个子菜单可同时开；图表重选同一滤波模式会重置自定义截止频率/采样率；ScriptCard 英文块残留中文；BlockingGate 卸载后标题仍闪烁；VirtualTable 拖拽卸载后 window 监听器残留 | 条件挂载对话框；父菜单统一子菜单 id；同模式早退；修文案；卸载清理；记录拖拽监听并在卸载/新拖拽前清理 |
| 工作区/导出 | migrate 不校验 formula 输出的 `resultMatrixId`；`suppressNativeMenu` 同实例双装一次 release 即失效；删除脚本输出遗留缓存；SVG 导出把根节点刚内联的样式又删掉；空 files 的 drop 不阻止浏览器默认行为 | 校验 `-1` 或正整数；引用计数；清理两份缓存；先删屏幕样式再内联；`preventDefault` 提前 |
| 开发/测试工具 | Windows CTest 把 `SKIP:` 记成 Passed；`dc_diff_run` 用例名不转义；`dev.sh` 构建失败时 trap 里变量未绑定；Vite 架构页对同前缀兄弟目录缺分隔符边界；`diff_fuzz` 生成 `-0` 经 JSON 变 `+0`，params 比较只在双方都有对象时进行；interactive.html 快速切换会覆写旧响应 | CMake 加 `SKIP_REGULAR_EXPRESSION`；JSON dumper 转义；初始化 PID；`pagesDir + sep` 边界；生成期归一 `-0→+0` 并比较 params 并集；加载序列守卫 |

未改：`F1` 的事件代际/重连对账、`F2` 的 `unitConversions` 契约、`F7/F8` 查询与坐标语义、`M-016` 的 label 往返格式、`M-070` 的根级 ErrorBoundary、`M-010` 的 DataFrame float32 口径。另有少量测试工装/脚本项（M-036、M-045–051、M-055/056/033/062、M-124/125、fixture_runner 畸形夹具保护）留在报告里，不涉及产品行为。

## 验证

- `npm run typecheck` 干净
- Vitest **1610 passed / 28 skipped**（77 文件）
- CTest **46/46**（5 个 opt-in 项按常规跳过）
- 生产构建 + 临时后端 E2E 冒烟 **103/103**
- `diff_fuzz` 三个 seed × 50,000 cases，`diverged=0`；`nodes_stress` 8 线程 × 100 轮 × 3 次、`http_stress` 4 轮 × 30 线程 × 5 请求 × 2 次，全部通过
- 覆盖页 `docs-check` 见收尾记录
