# 2026-12-12 架构页发布：生成页不入库，缺席时干净缺席

## 背景
Archify 生成的架构/类/序列/状态图页面（10 张，约 11 MB）要在 `/architecture/` 下随工作台发布。生成页是生成器输出，既有选择是不入库（`.gitignore` 忽略 `web/docs/diagrams/**/*.html`）；hub（`web/architecture.html`）入库。首版实现（`eca3d89`）无条件输出 hub：fresh clone / CI / GitHub Pages 上会出现一个带 10 个死链的入口——比没有这个页面更糟。

## 决定
- **生成页存在**（本机）：dev 中间件与生产构建照常服务 `/architecture/`（hub + 兄弟页，hub 同时落 `index.html` 与 `architecture.html`）。
- **生成页缺席**（fresh clone / CI / Pages）：功能**干净缺席**——构建不输出 `architecture/` 目录，dev 对 `/architecture*` 回 404，绝不回退 SPA 壳，绝不输出死链 hub。
- 目录穿越（`path.join` 归一后越出 pages 目录）一律 404；非 `/architecture*` 请求原样放行。
- 公网反向代理路由（Caddy `handle_path /architecture/*`）**未接**，是否公开另行决策；本决策只冻结构建与 dev 的语义。

## 登记
- `web/tests/ArchitecturePages.test.ts`：双场景（存在/缺席）× 构建输出与 dev 中间件，含穿越拒绝与非架构路径放行。
- 同轮补齐 200 MB 档位的登记缺口：`backend/tests/body_limit_test.cpp`（ctest `body_limit`）——声明 Content-Length 超 256 MiB 即 413 `payloadTooLarge`（0 字节请求体），拒绝后监听仍可用；恰在上限的接受侧需真实 256 MiB 体，仍由 perf harness 覆盖（`work/perf-200m-boundary`）。

## 被否决的替代方案
- **生成页入库**：11 MB 生成器输出进 git，推翻「生成页不入库」的既有选择；要公开应先解决可复现生成，而不是搬运产物。
- **无条件输出 hub**：Pages 上多一个死链入口，属公开回归。
