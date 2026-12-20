# A股人气榜多源汇总（同花顺 · 东方财富 · 雪球）

极简原生 HTML + CSS + JavaScript 前端 + 纯 Python 标准库采集脚本，支持**深色 / 浅色双主题切换**，内置 **GitHub Actions 定时采集 + GitHub Pages 自动部署**。

## 核心功能

- **多源实时直采**：同花顺人气 1 小时（100只）、同花顺人气 24 小时（100只）、东方财富人气榜（100只 + 批量实时行情）、雪球热股榜（免登录 8 只，支持配置 `XUEQIU_COOKIE` 扩展）、同花顺热门概念板块（20 个）。
- **六大视图全复刻与增强**：
  1. **综合热度榜**：加权归一化热度分（0–100）、4 点阵上榜覆盖、最佳/均位、跨平台共识度、中位数涨跌幅、涨跌停标记、全列可排序。
  2. **多榜共振**：筛选 $\ge 3$ 榜同步上榜的核心标的。
  3. **榜单分歧**：按共识度升序暴露多空博弈与平台分歧标的。
  4. **概念板块**：Top 20 热门概念与涨幅强度条，**支持点击任意概念一键联动筛选对应个股**。
  5. **分榜明细**：4 个单榜子视图，保留原榜名次、涨跌幅与源热度，同时透出多榜综合数据。
  6. **说明**：动态展示 4 源采集状态、算法公式、刷新架构与看板实战思路。
- **深色 / 浅色模式**：默认跟随系统偏好，右上角一键切换并记忆于 `localStorage`，首屏防闪烁。
- **高频实用交互**：点击个股展开 4 源明细与东财/同花顺/雪球外链直达、本地自选股收藏（`localStorage`）、`冷榜高涨` 快捷筛选、`/` 快捷聚焦搜索、UTF-8 BOM CSV 导出（Excel 打开不乱码）、5 分钟自动轮询 `data.json`。

## 文件结构

```text
a-share-hot-ranks/
├── index.html                      # 单页入口（原生 HTML5）
├── styles.css                      # 深色 / 浅色双主题样式系统
├── app.js                          # 零依赖原生前端交互逻辑
├── fetch_hots.py                   # 纯 Python 标准库多源采集与融合脚本
├── data.json                       # 采集生成的最新快照（前端每 5 分钟轮询）
├── data-fallback.js                # 本地直接双击 index.html 时的兜底数据
├── .nojekyll                       # 禁用 GitHub Pages Jekyll 处理
└── .github/workflows/deploy.yml    # GitHub Actions 定时更新 + Pages 自动发布
```

## 本地运行与调试

1. 抓取最新数据（仅需 Python 3，无需安装第三方包）：

```bash
python3 fetch_hots.py
```

2. 启动本地静态服务预览：

```bash
python3 -m http.server 8080
```

浏览器访问 `http://localhost:8080` 即可查看（也可直接双击 `index.html`，页面会自动回退到 `data-fallback.js`）。

## 挂载到 GitHub Pages（3 步上线）

1. 在 GitHub 新建一个仓库（例如 `a-share-hot-ranks`），并将本目录推送到 `main` 分支：

```bash
git init -b main
git add .
git commit -m "init: A股人气榜多源汇总看板"
git remote add origin git@github.com:shaDowPark/a-share-hot-ranks.git
git push -u origin main
```

2. 打开仓库的 `设置 (Settings)` → `Pages` → `Build and deployment` → `Source` 选择 **`GitHub Actions`**。
3. 打开仓库的 `Actions` 页面，可以看到 **`更新人气榜并部署 GitHub Pages`** 自动执行；你也可以随时点击 `Run workflow` 手动刷新一次数据。完成后即可通过 `https://shadowpark.github.io/a-share-hot-ranks/` 访问。

### 可选：解锁雪球完整热股榜

雪球免登录接口默认只返回前 8 名。如需拉取更多：
- 在仓库 `Settings` → `Secrets and variables` → `Actions` 中新增 Repository Secret：`XUEQIU_COOKIE`（填入登录雪球后的 Cookie 字符串，包含 `xq_a_token` 与 `u`）。
- 采集脚本会自动读取该环境变量，未配置时自动降级为游客模式，不影响其他榜单运行。
