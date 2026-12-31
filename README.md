# 📒 家账簿 HomeLedger

> **Fork 说明**：本仓库是 [sucraft-hub/homeledger](https://github.com/sucraft-hub/homeledger) 的 fork，由 [TsmRH](https://github.com/TsmRH) 维护。
> 原项目作者：**蘇先生**（GitHub: [sucraft-hub](https://github.com/sucraft-hub)），原始设计、代码与文档版权归原作者所有。
> 本 fork 在原项目基础上继续维护并追加改动，改动摘要见文末「Fork 变更与致谢」。

**自托管的家庭记账系统**：网页手动记账 + AI 截图/文本自动记账 + 开放 API 对接聊天机器人，所有账目数据都留在你自己的 NAS / 服务器上。

- **全类型记账**：支出 / 收入 / 转账 / 借贷 / 投资 / 报销 / 退款等 14 种交易类型、10 种账户、209 个内置分类，支持多币种与 AA 分账
- **AI 自动记账**：发一张账单截图或说一句话，自动识别分类、账户、金额后入库，账单原图随记录存档；未配置模型时内置规则引擎兜底，纯离线可用
- **家庭共享**：多账本、邀请码加入、四档成员角色、报表按成员拆分
- **理财规划**：预算、周期账单、订阅扣费、借贷台账、储蓄目标，到期与超支自动提醒
- **报表图表**：收支趋势、净资产曲线、分类构成、日历热力图，服务端 SVG 渲染、完全离线
- **部署简单**：`docker compose up -d` 一条命令跑通；也支持 `npm start` 直接运行与飞牛 fnOS 原生应用包（.fpk）；单文件 SQLite，备份 = 拷贝 `data/` 目录

技术形态：Node.js 22+ / Express / EJS / `node:sqlite`（Node 内置，无需编译），纯后端服务端渲染，零原生依赖，不依赖任何前端构建工具。

---

## 一、快速开始：Docker / Compose 部署（推荐）

### 方式 A：Docker Compose（复制粘贴即可安装）

新建一个空目录，把下面整块内容保存为 `docker-compose.yml`：

```yaml
services:
  homeledger:
    image: ghcr.io/sucraft-hub/homeledger:latest
    container_name: homeledger
    restart: unless-stopped
    environment:
      TZ: Asia/Shanghai
      SESSION_SECRET: "请改成随机长字符串"
      ADMIN_USER: "admin"
      ADMIN_PASSWORD: "请改成你的强密码"
    ports:
      - "5111:5111"
    volumes:
      - ./data:/data
```

然后在同目录执行一条命令：

```bash
docker compose up -d
```

打开 `http://<NAS或服务器的IP>:5111` 即可使用。

| 配置项 | 说明 |
| --- | --- |
| `image` | 官方预构建镜像（GitHub Actions 自动发布），无需本地构建 |
| `SESSION_SECRET` | 改成随机长字符串（`openssl rand -hex 32`），否则重启后登录态失效 |
| `ADMIN_USER` / `ADMIN_PASSWORD` | 首次启动自动创建的管理员（仅当库中还没有用户时生效） |
| `ports` | 左侧为对外访问端口，冲突可改；右侧保持 5111 |
| `volumes` | 账本数据、截图附件全部落在宿主机 `./data` 目录，**删容器不丢账**，备份就是拷这个目录 |
| `restart: unless-stopped` | 开机自启、异常自动拉起 |

### 方式 B：纯 Docker（不想用 Compose）

```bash
docker run -d --name homeledger --restart unless-stopped -p 5111:5111 \
  -e TZ=Asia/Shanghai -e SESSION_SECRET="请改成随机长字符串" \
  -v "$PWD/data:/data" ghcr.io/sucraft-hub/homeledger:latest
```

### 方式 C：从源码构建（不想用预构建镜像）

```bash
git clone https://github.com/TsmRH/homeledger.git && cd homeledger
docker compose up -d          # 仓库自带 docker-compose.yml（build: . 本地构建）
```

### 首次启动

程序会自动创建管理员，并在控制台打印账号：

| 用户名 | 密码 |
| --- | --- |
| `admin` | `admin888` |

> ⚠️ **首次登录后请立即在「设置 → 账号安全」修改密码。**
> 若要在首次启动时自定义账号，先在目录下建 `.env`（参考 `.env.example`）：
> ```env
> ADMIN_USER=你的用户名
> ADMIN_PASSWORD=你的强密码
> SESSION_SECRET=一串足够长的随机字符串
> ```
> `SESSION_SECRET` 强烈建议修改，否则重启后所有登录态失效（并不影响数据）。

### 其他部署方式

- **直接运行（本地开发 / 已有 Node 22+ 环境）**：
  ```bash
  cd homeledger
  npm install          # 仅 3 个纯 JS 依赖，80 个包，无原生编译
  npm start            # 打开 http://localhost:5111
  ```
- **飞牛 fnOS 原生应用**：无需 Docker，下载 Releases 里的 `.fpk` 一键安装，见[第五节](#五飞牛-fnos-应用包fpk)

---

## 二、功能一览

### 记账内核

- **14 种交易类型**：支出 / 收入 / 转账 / 借出 / 借入 / 还款（收/付）/ 报销 / 退款 / 手续费 / 利息 / 投资买入 / 投资卖出 等
  - 转账、借贷、投资买卖 **不计入收支统计**，只影响账户余额，统计口径更准确
- **10 种账户类型**：现金 / 储蓄卡 / 信用卡 / 电子钱包 / 投资 / 应收 / 应付 / 固定资产 / 负债 / 其他
  - 信用卡支持额度、账单日、还款日
- **209 个内置分类**（支出 176 + 收入 33），两级树形，可自由增删改
- **标签**、**商家**、**备注**、**附件凭证**
- **AA 分账**：一笔消费拆给多个成员，各自承担份额
- **多币种**：原币金额 + 汇率 + 折算本位币金额

### AI 记账

- **站内 AI 小助手**：全站右下角浮动助手，发文字或截图**直接自动记账**（识别 + 入库一步完成），未配置模型时规则引擎兜底
- **截图记账**：拖拽 / 粘贴 / 选择账单截图 → 视觉大模型识别 → 生成结构化草稿 → 二次确认后入库
- **截图自动存档**：记账用的账单图会一并保存并关联到对应记录，交易列表有 📎 标记、详情页可回看原图
- **文本记账**：「晚餐 88 打车 26.5」这类自然语言直接拆成多笔
- **模型可切换**：设置页一键读取接口的可用模型列表，下拉切换；也可手填任意 OpenAI 兼容模型名
- **双引擎设计**：
  - **视觉/文本大模型**：OpenAI 兼容接口，可接智谱 GLM、通义千问、DeepSeek、本地 Ollama
  - **规则引擎兜底**：**未配置任何 API Key 时自动降级**，靠关键词规则 + 金额/日期正则解析，纯离线可用、零成本
- 自动推断分类、账户、日期、金额，识别不了的在确认页手动改

### 家庭多人共享

- 一个账本可邀请多名成员，角色分 **所有者 / 管理员 / 成员 / 只读**
- 邀请码加入，成员可各自记账，报表支持按成员维度拆分
- 支持多账本切换（个人账本 / 家庭账本 / 旅行账本…）

### 规划与提醒

- **预算**：按月 / 季 / 年设总额或分类预算，周期内实时进度，超支预警
- **周期账单**：房租、工资等固定收支自动按期记账
- **订阅扣费**：软件 / 会员 / 云盘 / 服务器的自动续费集中管理
  - 计费周期支持每周 / 每月 / 每季 / 每半年 / 每年，可设「每 N 期」与扣费日（大小月自动收敛）
  - 月付与年付**统一摊平成月均**，一眼看出每月固定被扣多少钱、全年合计多少
  - 到期**自动记账**（`source=subscription`，可在账单明细按「订阅」筛选），也可关掉自动记账改成只提醒
  - 试用期管理：试用结束前提醒、到期自动转为生效中
  - 支持暂停 / 恢复 / 跳过本期 / 标记已取消 / 删除，历史扣费记录始终保留
  - 内置 Netflix、Spotify、iCloud+、ChatGPT Plus 等常用服务快选，一键带出图标与周期
- **借贷台账**：借出借入登记、还款进度、到期提醒
- **储蓄目标**：目标金额 + 截止日期 + 进度条
- **通知中心**：预算预警、账单与订阅到期、借贷逾期、目标达成（同一提醒自动去重，不会重复轰炸）

### 报表与图表

- 收支总览、**净趋势**、**净资产曲线**
- 分类 / 子分类构成、**成员维度**、**每日分布**
- 排行条、环形图、柱状图、折线图、**日历热力图**
- 时间范围预设：本月 / 上月 / 本年 / 自定义区间

### 数据进出

- **导入**：支付宝账单 CSV（自动识别 GBK 编码）、微信支付账单 CSV、通用 CSV
  - 自动识别来源、映射分类与账户、按「日期+金额+商家」去重
  - 自动跳过交易关闭 / 已退款 / 失败的记录
  - **「不计收支」记录单独归类**（提现、充值、零钱通转出等）：默认不导入，可勾选一并导入并记为账户间转账，保证双边平衡
- **导出**：CSV（带 BOM，Excel 直接打开不乱码）/ JSON 全量导出
- **备份**：一键下载数据库文件，也支持上传还原

### 其他

- 记账日历（按日查看、热力着色）
- 全局搜索与多维筛选（类型 / 分类 / 账户 / 成员 / 标签 / 日期 / 关键词 / 报销状态）
- 批量操作（批量改分类、批量删）
- 报销台账（标记待报销 / 已报销）
- 审计日志（谁在什么时候改了什么）
- 通知中心
- **关于页**（`/about`）：产品介绍、功能亮点、版本日志、隐私声明、运行环境展示；
  「提功能需求」一键跳转 GitHub Issues（在 `src/lib/about.js` 的 `GITHUB_REPO`
  或环境变量 `HOMELEDGER_GITHUB_REPO` 中填入仓库地址即可开启，未配置时按钮置灰）
- PWA：手机可「添加到主屏幕」，像 App 一样用
- 浅色 / 深色主题自动跟随系统
- 移动端适配：底部导航栏 + 悬浮记账按钮

---

## 三、配置 AI 识别

登录后进入 **「AI 记账」→ 右上角设置**，填写：

| 项 | 说明 |
| --- | --- |
| 服务地址 | OpenAI 兼容的 `base_url`，例如智谱 `https://open.bigmodel.cn/api/paas/v4` |
| API Key | 你的密钥 |
| 模型名 | **自由填写，不固定**。填该 `base_url` 支持的任意模型名即可，例如 `glm-4v-flash`、`qwen-vl-plus`、`gpt-4o-mini`、`qwen2.5vl:7b`。截图记账必须填**能读图的视觉模型** |
| 模型支持图片（视觉） | **截图记账必须勾选**。取消勾选后程序不会把图片发给模型，会提示「当前模型未开启视觉能力」 |
| 自动入库 | 开启后识别结果直接记账；默认关闭，先出草稿让你确认 |

**不填任何配置也能用** —— 会走内置规则引擎，截图识别不可用，但文本记账和账单 CSV 导入照常工作。

**怎么知道有哪些模型可选？** 模型名旁边有 **「获取可用模型」** 按钮：

1. 填好「接口地址」和「API Key」（没有 Key 的本地模型可留空）→ 点 **获取可用模型**
2. 程序会读取该接口的模型清单，下拉框里能读图的标 **✅**（按模型名判断，判断不出就不标）
3. 选中一个即自动填入模型名，并联动勾选/取消「模型支持图片（视觉）」→ 最后点 **保存配置**

同一个网关（one-api / LiteLLM / Ollama 等）通常挂着多个模型，模型名也可以手动填写，不限于清单。
**换了接口地址就要跟着换模型名。** 也可以直接用命令行看：

```bash
curl -s "$BASE_URL/models" -H "Authorization: Bearer $API_KEY"
```

> 列表里的 ✅ 只是按模型名推测（网关不返回模态信息），不确定时以模型文档为准，填好后点「测试连接」验证。

> **报「模型返回 429：访问量过大」？** 免费视觉模型（`glm-4v-flash` 这类）在高峰期经常限流，此时程序会降级为规则解析、截图识别不出来。解决办法：换同一网关下的另一个视觉模型，或稍后重试。

> **报「`type` 参数非法，取值范围 ['text']」？** 说明你填的是**纯文本模型**（如 `glm-4.7-flash`、`deepseek-chat`），它不接受图片。换成视觉模型即可。

> **截图识别报「模型不支持图片 / url cannot be empty」？** 先确认「模型支持图片（视觉）」已勾选，再点「测试连接」核实模型确实能读图（纯文本模型不行，需换成 `glm-4v-flash`、`qwen-vl-plus` 这类视觉模型）。

> 数据安全提示：截图识别会把图片发往你配置的模型服务。若账目敏感，可指向局域网内的 Ollama，数据不出内网。

> **局域网地址 ≠ 一定不用填 Key。** 系统把 `localhost` / `127.0.0.1` / `192.168.*` / `10.*` 视为「本地推理」，允许 Key 留空（直连 Ollama 就是这种）。但如果你在 NAS 上跑的是 one-api、LiteLLM 这类**带鉴权的网关**，仍然必须填 Key —— 否则请求会返回 `401`，界面会提示「该接口需要 API Key」。

---

## 四、开放 API：小龙虾（OpenClaw）自动记账

想**在飞书 / 企业微信 / Telegram 里直接发截图或说一句话就记账**？给飞牛上的小龙虾配一个技能即可，家账簿已内置配套的开放 API。

**① 生成令牌**：家账簿「设置 → 开放 API」→ 生成新令牌（明文只展示一次）。

**② 安装技能**：把 `openclaw-skill/homeledger-bookkeeping/` 整个目录放进小龙虾的技能目录（或在技能页导入），并在技能配置里填：

- `HOMELEDGER_URL`：家账簿地址，如 `http://<NAS_IP>:5111`
- `HOMELEDGER_TOKEN`：第①步生成的令牌

**③ 开聊天**：发一张支付截图说"记一下"，或直接说"午饭 35 元"，小龙虾会调 API 自动记账并汇报。

开放 API（v2）一览，鉴权均为 `Authorization: Bearer <令牌>`：

**记账 / 识别**

| 接口 | 用途 |
| --- | --- |
| `POST /api/open/transactions` | 直接记一笔（中文类型别名、按名称解析分类/账户、`create_accounts` 控制自动建账户；外币按 `exchange_rates` 自动取汇率） |
| `POST /api/open/transactions/batch` | 批量记多笔（最多 100，逐条返回错误） |
| `POST /api/open/ai/bill` | 截图 / 文字识别记账；`confirm:false` 返回草稿 + `draft_token`（30 分钟有效），`confirm:true` 直接入库 |
| `POST /api/open/ai/bill/confirm` | 按 `draft_token` 确认草稿入库（可传 `items` 修改草稿） |

**查账 / 改账**

| 接口 | 用途 |
| --- | --- |
| `GET /api/open/transactions` | 列表 + 筛选（`from/to/month/type/kind/category/account/q/min_amount/max_amount/reimbursable/sort`）+ 分页 + 收支小计 |
| `GET /api/open/transactions/:id` | 单笔详情（含标签、已关联截图） |
| `PATCH /api/open/transactions/:id` | 修改部分字段（分类/账户/金额/备注/商家/日期/类型/标签/报销标记） |
| `DELETE /api/open/transactions/:id` | 软删除 |
| `POST /api/open/transactions/:id/reimburse` | 把「待报销」记录标记为已报销 |
| `GET /api/open/transactions/recent?limit=10` | 最近记账（每笔含 `images`） |
| `GET /api/open/attachments/:id` | 取回某张账单截图 |

**统计 / 基础数据 / 规划**

| 接口 | 用途 |
| --- | --- |
| `GET /api/open/summary` | 区间收支汇总（收入/支出/结余/笔数/日均），缺省当月 |
| `GET /api/open/stats/categories` | 分类构成（金额/占比/笔数） |
| `GET /api/open/stats/trend?months=6` | 月度趋势 |
| `GET /api/open/stats/members` | 按成员聚合 |
| `GET /api/open/accounts` | 账户 + 余额 + 净资产 |
| `GET /api/open/categories` | 分类树/路径（记账前确认分类名用） |
| `GET /api/open/budgets` · `/subscriptions` · `/debts` · `/goals` · `/recurring` | 预算进度、订阅、借贷、储蓄目标、周期账单列表 |
| `GET /api/open/members` · `/stats/daily` | 成员列表、按日收支汇总 |

**写操作（基础数据 / 规划）**

| 接口 | 用途 |
| --- | --- |
| `POST/PATCH /api/open/accounts[/:id]` | 新建/修改账户（类型、初始余额、额度、账单日、归档等） |
| `POST/PATCH /api/open/categories[/:id]` | 新建/修改自定义分类（支持父子分类） |
| `POST/PATCH /api/open/budgets[/:id]` | 新建/修改预算（总额 / 分类 / 账户，月/周/年/自定义周期） |
| `POST/PATCH /api/open/goals[/:id]` · `POST /api/open/goals/:id/deposit` | 新建/修改储蓄目标、存入/取出（可同时生成流水） |
| `POST/PATCH /api/open/subscriptions[/:id]` | 新建/修改订阅扣费（周期、下次扣费日、自动记账等） |
| `POST/PATCH /api/open/recurring[/:id]` | 新建/修改周期账单规则（items 条目数组） |

**附件 / 收据归档**

| 接口 | 用途 |
| --- | --- |
| `POST /api/open/attachments` | 上传图片：`Content-Type: image/*` 直接传二进制，或 JSON `{ data_url }`；可带 `txn_id` 直接关联交易 |
| `POST /api/open/transactions/:id/attachments` | 把已上传附件（`attachment_id` / `attachment_ids`）关联到交易 |
| `POST /api/open/ai/bill` | 支持传 `attachment_ids`（已上传附件 id）代替 dataURL；识别成功后才保存新图，不再产生孤儿图片 |

**约定与安全**

- 返回：成功 `{ "ok": true, ... }`；失败 `{ "ok": false, "code": "ERROR_CODE", "error": "..." }`（HTTP 状态码语义正确）
- 写入接口支持 `Idempotency-Key` 请求头：24 小时内相同 key 重放首次结果（防重试重复记账）
- 令牌有两种权限：`读写` / `只读`（`scopes=read`）；只读令牌所有写接口返回 403
- 角色校验：账本内 `只读` 成员即使持读写令牌也不能写；未被加入账本的用户令牌直接 403
- 限流：每令牌 120 次/分钟（可用环境变量 `OPEN_API_RATE_LIMIT` 调整）
- 审计：所有开放 API 调用记入审计日志并归属到令牌所属用户
- 账单截图 `/uploads/...` 现在需要网页登录会话或有效 `Authorization: Bearer` 令牌才能访问（原先免鉴权）；外部机器人请用 `GET /api/open/attachments/:id`

**MCP 端点（DSH / Claude Desktop 等 MCP 客户端）**

- `POST /api/open/mcp`：Streamable HTTP，JSON-RPC 2.0，鉴权沿用同一 Bearer 令牌（不支持的 GET 返回 405）。
- 暴露 39 个工具，覆盖：记账/识别（`add_transaction`、`add_transactions_batch`、`add_bill_from_text`、`add_bill_from_image`、`confirm_bill_draft`）、查改（`list_transactions`、`get_transaction`、`update_transaction`、`delete_transaction`、`mark_transaction_reimbursed`、`list_recent_transactions`）、统计（`get_summary`、`get_category_breakdown`、`get_trend`、`get_daily`）、基础与规划读写（`list_accounts` / `create_account` / `update_account`、`list_categories` / `create_category` / `update_category`、`list_budgets` / `create_budget` / `update_budget`、`list_goals` / `create_goal` / `update_goal` / `deposit_to_goal`、`list_subscriptions` / `create_subscription` / `update_subscription`、`list_recurring` / `create_recurring` / `update_recurring`、`list_debts`、`list_members`）、附件（`upload_attachment`、`attach_image_to_transaction`、`get_attachment`）。
- 写入类工具支持可选 `idempotency_key` 参数（对应 `Idempotency-Key` 请求头）。
- 在 MCP 客户端里配置 `streamable-http` + `url: http://<地址>:5111/api/open/mcp` + `Authorization: Bearer <令牌>` 即可使用。

**账单截图会随记录一起存档。** `confirm:true` 入库时，发来的图片会保存到附件库并关联到这批记录上
（一图一笔则一一对应，否则整组图挂在第一笔），响应里给出对应关系：

```json
{ "ok": true, "created": 1, "ids": [128],
  "images": [{ "id": 7, "path": "/uploads/202609/1730f3a2.png", "size": 42813, "txn_id": 128 }] }
```

- 草稿模式（`confirm:false`）默认**不留档**，避免试探性调用堆积无用图片；需要留档时传 `"save_images": true`
- 网页端「AI 截图记账 → 识别历史」和「设置旁的『账单截图』」页面可查看全部存档，交易列表有 📎 标记、编辑页可直接看图

安全设计：令牌库中只存 SHA-256 摘要，可随时吊销、即时生效；接口不走网页会话与 CSRF；所有调用记入审计日志。令牌只绑定创建者当前账本，请勿泄露——拿到令牌就能写账。

---

## 五、飞牛 fnOS 应用包（.fpk）

无需 Docker，应用内置 Node.js 运行时，以飞牛应用形式安装到系统应用中心：

1. 下载 `.fpk`（见 GitHub Releases，或自行打包：`bash packaging/fpk/build-fpk.sh`）
2. 飞牛桌面 → **应用中心** → 右上角 **设置** → **手动安装应用** → 选择 `.fpk`
3. 安装后桌面出现「家账簿」图标，点击在浏览器打开，默认端口 **5111**
4. 账本数据存放在飞牛托管的应用数据目录（`TRIM_PKGVAR/data`），**升级/覆盖安装不丢数据**；只有卸载（且勾选「清除本地数据」）才会删除 —— 升级请**直接覆盖安装，不要先卸载**

打包细节见 `packaging/fpk/README.md`。

---

## 六、备份与迁移

**备份**：整个 `data/` 目录就是全部数据。

```bash
# 停服务后直接拷贝
tar -czf homeledger-backup-$(date +%F).tar.gz data/
```

- Docker 部署：NAS 上的 `./data` 目录
- 也可在「系统管理 → 备份」里直接下载 `.db` 文件
- **还原**：停服务 → 用备份覆盖 `data/` → 启动

建议配合 NAS 的快照/同步套件（如飞牛的备份、Hyper Backup）做定期异地备份。

---

## 七、安全说明

- 密码用 **scrypt** 加盐哈希存储，不存明文
- 会话持久化在 SQLite，重启不掉线
- 全站 **CSRF 令牌**保护所有写操作
- 登录失败 **限流**，防暴力破解
- 角色权限（只读 / 成员 / 管理员 / 所有者）在服务端强制校验
- 建议：**只在局域网内使用**；若要暴露到公网，请套一层反向代理 + HTTPS，并设置 `COOKIE_SECURE=true`

---

## 八、目录结构

```
homeledger/
├── server.js               # 入口：初始化、中间件、路由挂载、优雅关闭
├── src/
│   ├── db.js               # 建表、种子数据、预编译语句、余额重算引擎
│   ├── lib/
│   │   ├── auth.js         # scrypt 哈希、会话存储、权限、CSRF、审计、通知
│   │   ├── txn.js          # 交易写入/查询/统计聚合
│   │   ├── ai.js           # 双引擎 AI（大模型 + 关键词规则）
│   │   ├── attachments.js  # 账单截图存档（Web 与开放 API 统一路径）
│   │   ├── subscriptions.js# 订阅扣费：周期生成、摊平月均、到期提醒
│   │   ├── importers.js    # 支付宝/微信/通用 CSV 解析与入库
│   │   ├── charts.js       # 服务端 SVG 图表引擎
│   │   ├── scheduler.js    # 周期账单、订阅扣费、预算预警、到期提醒
│   │   ├── about.js        # 关于页数据（仓库地址、版本日志）
│   │   ├── formdata.js     # 表单下拉数据
│   │   └── util.js         # 金额/日期/转义工具
│   ├── routes/             # auth / dashboard / transactions / accounts / planning / subscriptions / ai / reports / admin / about / openapi
│   └── views/              # EJS 模板（含 layout 布局与 partials）
├── public/                 # css / js / manifest（PWA）
├── scripts/                # reset-password.js 密码重置 / seed-demo.js 演示数据
├── openclaw-skill/         # 小龙虾自动记账技能（对接开放 API）
├── test/                   # 回归套件（verify-*.js）+ 一键跑批 run-all.js + 静态自检 selfcheck-static.js
├── data/                   # SQLite 数据库 + 上传的附件（备份就拷这个）
├── Dockerfile
└── docker-compose.yml
```

### 回归测试

改完代码提交前跑一遍（每个套件自动起独立实例、独立数据目录，互不污染）：

```bash
node test/run-all.js            # 全量 7 套件，约 30 秒，全绿即通过
node test/selfcheck-static.js   # 静态自检：模板编译 / JS 语法 / 版本一致性 / 悬空引用
```

单个套件手动跑：先 `PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify node server.js` 起隔离实例，再 `node test/verify-xxx.js`（套件会读 `DATA_DIR` 环境变量核对落盘文件）。

---

## 九、常见问题

**Q：端口被占用？**
改 `.env` 里的 `PORT`，或用 `PORT=9000 npm start`。

**Q：忘记管理员密码？**
先试默认账号 `admin / admin888`（仅当库里没有用户时才会创建）。改过密码且忘记时，用仓库自带的**密码重置脚本**（数据不会丢）：

```bash
# 1. 找到数据目录（NAS 上可执行下面这句定位）
find /vol1 -name homeledger.db 2>/dev/null

# 2. 重置密码（DATA_DIR 指向 homeledger.db 所在目录；node 可用应用内置 runtime/node）
DATA_DIR=/path/to/data node scripts/reset-password.js admin "新密码"
```

脚本会更新密码哈希并清除该用户的全部登录会话，立即生效。也可以用 sqlite 工具删除 `users` 表中该记录后重启，程序会重新引导创建默认管理员（账本成员关系会丢失，不推荐）。

**Q：导入后账户余额不对？**
导入的记录按账单里的「收/付款方式」自动建/匹配账户。若你的账户名和账单里的不一致，请在「账户」里改名对齐后再重新导入，或导入后在账户页手动调整初始余额。

**Q：截图识别一直失败？**
先确认「AI 记账」设置里的服务地址、Key、模型名是否填对，并且**所选模型支持图片输入**。不配置则只能用文本记账。

报 `401` 且提示「该接口需要 API Key」→ 你的网关要鉴权，去设置里补 Key。
报「接口地址或模型名含有非法字符」→ 复制粘贴时带进了中文或全角符号（如全角连字符 `－`），重打一遍即可。

**Q：保存 AI 设置后，API Key 会被页面上那串圆点覆盖吗？**
不会。输入框既**不回填真实 Key，也不回填掩码**，所以不存在「只改了模型名却把掩码存成 Key」这回事；留空保存 = 保持原值，要更换就直接粘贴新 Key，要删掉就勾选「清除已保存的 API Key」。历史上被掩码污染过的配置，程序启动后会自动清除，重新粘贴一次 Key 即可。

**Q：数据存在哪？会丢吗？**
全部在 `data/` 目录。只要这个目录在，账就不会丢。所以**务必定期备份它**。

---

## 十、Fork 变更与致谢

- **原项目**：[sucraft-hub/homeledger](https://github.com/sucraft-hub/homeledger)（作者：蘇先生 / [sucraft-hub](https://github.com/sucraft-hub)）
- **本 fork**：[TsmRH/homeledger](https://github.com/TsmRH/homeledger)（维护者：[TsmRH](https://github.com/TsmRH)）
- **本 fork 改动摘要**（详见 git 历史）：
  - 宽屏下内容区居中显示（`public/css/app.css`）
  - 开放 API v2：交易查询/统计/修改/删除/批量、AI 草稿令牌与 `draft_token` 确认、幂等键、令牌 `scopes` 与只读角色校验、附件上传与关联、规划类数据读写、限流、审计归属修复、`/uploads` 访问鉴权
  - 内置 MCP 端点 `/api/open/mcp`（39 个工具），供 DSH 等 MCP 客户端使用
  - 修复：周期账单 payload 解析、借贷/储蓄生成流水缺账户时的 500、`reimbursable=no` 过滤、幂等键按接口隔离
  - 回归测试：修复日期敏感用例（年付日期、预算预警）
- 原项目的 Docker 镜像（`ghcr.io/sucraft-hub/homeledger`）与 fnOS 安装包仍由原项目发布，**不含本 fork 改动**；使用本 fork 改动请从源码运行（`npm start`）或自行构建镜像。
