# dsh-env-wallpaper

> 让 DSH 的界面背景跟着窗外的天气变：自动定位 → 查天气 → 搜图 → 换壁纸。

一个 DeepSeek Harness（DSH）插件。它按你的位置取当地天气，把天气和昼夜拼成搜索词，
找到一张够大够清晰的图，直接应用为 DSH 外壳背景。

## 特性

- **自动定位**：按公网 IP 判断城市，无需配置；支持手动经纬度覆盖，防止代理导致偏移
- **天气驱动**：WMO 天气码映射成 `clear` / `rainy` / `snowy` / `foggy` 等英文词，叠加昼夜状态
- **多图源**：通过 [`dsh-image-hunt`](https://github.com/fomalhaut1998/dsh-image-hunt) 的 `image_search` 工具搜图（默认 bing）
- **画质门槛**：从下载字节解析真实像素宽度，不足 `MIN_WIDTH`（默认 1920）的候选直接跳过
- **落地上屏**：经 [`dsh-shell-wallpaper`](https://github.com/1020252969/dsh-wallpaper) 应用，约 1 秒内重绘
- **自动清理**：只保留最近 10 张壁纸
- **可观测**：每轮结果写入 JSON；GUI 没有控制台也能查

## 工作原理

```mermaid
flowchart LR
  A{填了手动坐标?} -->|是| B[用手动位置]
  A -->|否| C[IP 定位接口]
  C -->|超时/失败| D[静默回落北京]
  C -->|成功| B
  B --> E[Open-Meteo 取天气]
  D --> E
  E --> F[WMO 天气码 + 昼夜 → 搜索词]
  F --> G[image_search 搜图]
  G --> H{真实宽度 ≥ 1920?}
  H -->|否| I[下一个候选] --> H
  H -->|是| J[写入 settings.json]
  J --> K[壁纸插件重绘]
  J --> L[清理旧图，保留 10 张]
```

启动时立即执行一次，之后每 30 分钟一轮。

## 依赖

| 依赖 | 要求 | 用途 |
| --- | --- | --- |
| DSH | 支持 bundle 的版本（本项目在 0.3.0-rc.1 桌面版验证） | 宿主 |
| `dsh-image-hunt` | **已安装并启用 bundle** | 提供 `image_search` 等工具 |
| `dsh-shell-wallpaper` | **已安装并启用 bundle** | 渲染背景，持有壁纸设置 |

> `dsh-image-hunt` 只装成 npm 依赖是不够的，必须在 Plugins 页面启用对应 bundle。
> 否则它的工具不会注册，本插件会退回调用它导出的 `searchAll`（记录里 `via` 会变成 `package:searchAll`）。

## 安装

### 方式一：界面

1. 打开 DSH 的 **Plugins** 页面
2. **Add plugin** → 选择本仓库目录（含 `package.json` 的那层）
3. 确认对应 bundle 已启用

### 方式二：命令行

```powershell
dsh plugin --profile desktop add file:<本仓库绝对路径>
```

`dsh plugin add` 只是把参数转发给 profile 里的 pnpm，**不会把包登记进 `dsh.profile.bundles`**，
装完仍需在 Plugins 页面启用。

### 改完代码后如何生效

安装是把文件复制进 profile，不是软链接，所以改完需要同步并重载：

```powershell
$src = '<本仓库路径>'
$dst = "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-env-wallpaper"
Copy-Item "$src\index.js" $dst -Force
```

然后在 Plugins 页面把该插件关掉再打开，无需重启 DSH。

## 配置

所有可调项都在 `index.js` 顶部。

### 定位

默认走 IP 自动定位，接口按顺序尝试：`ip-api.com` → `ipapi.co`，单个超时 5 秒，
全部失败则静默回落北京（`39.9042, 116.4074`），插件不会崩。

> ⚠️ **自动定位基于 IP，开代理/VPN 会不准**——接口返回的是代理机房所在城市。
> 这种情况下请手动覆盖。

```js
const MANUAL_CITY = ''      // 英文城市名，只影响搜索词，例如 'Shanghai'
const MANUAL_LAT  = null    // 纬度，例如 31.2304
const MANUAL_LON  = null    // 经度，例如 121.4737
```

- `MANUAL_LAT` 与 `MANUAL_LON` **必须同时填写**；只填一个会被忽略，回到 IP 定位
- 坐标为非法值（纬度绝对值 > 90、经度 > 180）时同样忽略
- 南纬、西经用负数：悉尼 `-33.8688, 151.2093`
- `MANUAL_CITY` 留空则搜索词用 `Beijing`

常见坐标：

| 城市 | MANUAL_CITY | MANUAL_LAT | MANUAL_LON |
| --- | --- | --- | --- |
| 北京（默认） | `'Beijing'` | `39.9042` | `116.4074` |
| 上海 | `'Shanghai'` | `31.2304` | `121.4737` |
| 深圳 | `'Shenzhen'` | `22.5431` | `114.0579` |
| 哈尔滨 | `'Harbin'` | `45.75` | `126.65` |
| 东京 | `'Tokyo'` | `35.6762` | `139.6503` |
| 伦敦 | `'London'` | `51.5074` | `-0.1278` |

### 刷新频率

```js
/** 刷新周期：30 分钟 */
const REFRESH_MS = 30 * 60 * 1000
```

| 想要的频率 | 写法 |
| --- | --- |
| 15 分钟 | `15 * 60 * 1000` |
| 1 小时 | `60 * 60 * 1000` |
| 6 小时 | `6 * 60 * 60 * 1000` |

建议不低于 10 分钟：每轮都会真实请求定位、天气和图片站点，过密容易被限流。

### 其它参数

| 常量 | 默认值 | 说明 |
| --- | --- | --- |
| `GEO_TIMEOUT_MS` | `5000` | 单个定位接口的超时 |
| `ENGINE` | `'bing'` | 图源（`huaban` 对英文词常返回 0 条） |
| `QUERY_SUFFIX` | `'daylight high resolution'` | 追加到搜索词，试图推向日间/高清 |
| `MIN_WIDTH` | `1920` | 接受的图片最小真实宽度 |
| `MAX_KEEP` | `10` | 壁纸保留张数 |
| `CANDIDATE_LIMIT` | `10` | 每轮最多检查的候选数 |
| `MAX_IMAGE_BYTES` | `12 MiB` | 单张图片体积上限 |

#### 关于「白天 / 夜晚」的取舍

实测（图源 bing）追加 `sunny daylight blue sky` 后，夜景图确实从第 1 位掉到第 4 位，
但顶上来的白天照片多来自图库站，宽度只有 1200 / 1300 / 1600 px，会被 `MIN_WIDTH` 拦下；
而 4K 壁纸站的图往往就是黄昏/夜景。因此严格 1920 宽度下仍可能选中一张黄昏照。
想要白天光照优先，把 `MIN_WIDTH` 调到 `1600` 左右即可。

## 运行记录

GUI 没有附加控制台，每轮结果写在这个文件：

```
%USERPROFILE%\.dsh\profiles\desktop\storages\env-wallpaper\latest-search.json
```

| 字段 | 含义 |
| --- | --- |
| `location` | 解析到的位置及 `source`（`manual` / `ip:<host>` / `fallback`） |
| `term` / `query` | 基础搜索词 / 实际发给引擎的查询 |
| `via` | `tool:image_search` 或兜底的 `package:searchAll` |
| `wallpaper` | 实际应用的图片：`url`、`width`、`height`、`imagePath` |
| `attempts` | 被跳过的候选及原因 |
| `pruned` | 本轮删除的旧壁纸 |
| `errors` | 图源返回的错误 |

## 目录结构

```
dsh-env-wallpaper/
├── index.js              # 插件主体（Host）
├── cordis.patch.yml      # bundle 补丁：插入 env-wallpaper 行
├── package.json          # 清单，声明 dsh.bundle.patch 与导出
├── icon.svg              # Plugin Manager 图标
├── locale/
│   ├── en.json           # 英文标题/描述
│   └── zh.json           # 中文标题/描述
├── docs/
│   └── DETAIL.md         # 插件详情页文档
├── README.md
└── LICENSE
```

运行时与仓库分开：壁纸、`settings.json` 和运行记录都在 `~/.dsh/` 下，不属于本仓库。

## 排错

| 现象 | 排查方向 |
| --- | --- |
| 城市不对 | 代理导致 IP 偏移，改用 `MANUAL_*` |
| `location.source` 一直是 `fallback` | 两个定位接口都不通，检查网络，或直接手动配置 |
| 手动配置没生效 | 确认两个坐标都填了、是数字、没加引号 |
| 换了壁纸但界面没变 | 确认 `dsh-shell-wallpaper` 已启用；它每 900 ms 轮询配置 |
| `via` 是 `package:searchAll` | `dsh-image-hunt` 的 bundle 没启用 |
| `wallpaper` 一直是 `null` | 看 `attempts`，全被 `too-narrow` 就调低 `MIN_WIDTH` |
| 后台没动静 | 插件未加载，去 Plugins 页面确认行状态 |

## 已知限制

- 自动定位基于公网 IP，代理/VPN 下会偏到代理所在城市，需手动覆盖
- IP 定位只到城市级，不是街道级
- 只在刷新时跟随天气，没有手动「立即换一张」
- 昼夜只靠搜索词区分，没有做图片明暗识别
- 壁纸随天气变化，同一张图不会长期停留

## License

[MIT](LICENSE)
