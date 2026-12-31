'use strict';
/**
 * MCP（Model Context Protocol）端点：/api/open/mcp
 *
 * 挂载在开放 API 路由下，鉴权沿用父路由的 Bearer 令牌（requireToken 已执行）。
 * 传输：Streamable HTTP（POST JSON-RPC 2.0；不支持 SSE，GET 返回 405）。
 * 协议：兼容 2025-06-18 时代握手；新客户端探测 server/discover 会收到 -32601 并回退 initialize。
 * 工具实现：每个工具按映射调用本机开放 API（携带同一 Authorization 头），复用全部业务逻辑。
 */
const express = require('express');

const router = express.Router();

const SERVER_INFO = { name: 'homeledger', version: '2.0.0' };
const SUPPORTED_VERSIONS = ['2025-06-18', '2025-11-25', '2025-03-26', '2024-11-05', '2024-10-07'];
const DEFAULT_VERSION = '2025-06-18';

const INSTRUCTIONS = [
  '家账簿 HomeLedger 记账工具（家庭自托管账本）。',
  '常用流程：记账用 add_transaction（已知字段时最稳）或 add_bill_from_text / add_bill_from_image（自然语言/截图识别）；',
  '不确定分类或账户时先调用 list_categories / list_accounts；查账用 list_transactions / get_summary / get_category_breakdown；',
  '改错/删除用 update_transaction / delete_transaction；近期记录用 list_recent_transactions。',
  '所有金额字段：*_cents 单位为分，amount 单位为元。',
].join('\n');

/* ------------------------------- 工具表 ------------------------------- */

const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });
const bool = (description) => ({ type: 'boolean', description });

const TOOLS = [
  {
    name: 'add_transaction',
    description: '记一笔账（直接入库）。金额单位元；type 默认 expense（支出）。分类按名称（须已存在，可用 list_categories 查询）；账户按名称（不存在默认自动创建）。',
    inputSchema: {
      type: 'object',
      properties: {
        type: str('交易类型：expense 支出（默认）/ income 收入 / transfer 转账 / lend 借出 / borrow 借入 / repay_receive / repay_pay / reimburse / refund / fee / interest / invest_buy / invest_sell / adjust；也接受中文（支出/收入/转账等）'),
        amount: num('金额（元，正数）'),
        category: str('分类名或路径，如 "餐饮"、"交通/打车"'),
        account: str('账户名，如 "微信钱包"、"银行卡"'),
        to_account: str('转入账户（仅 transfer / invest_* 需要）'),
        date: str('日期 YYYY-MM-DD，缺省今天'),
        merchant: str('商家'),
        note: str('备注'),
        tags: str('标签，空格或逗号分隔'),
        is_reimbursable: bool('是否待报销'),
        currency: str('币种，默认 CNY'),
        rate: num('汇率（1 外币 = rate 本币），缺省查汇率表'),
        create_accounts: bool('账户不存在时是否自动创建，默认 true'),
      },
      required: ['amount'],
    },
    request: (a) => ({
      method: 'POST', path: '/transactions',
      body: pick(a, ['type', 'amount', 'category', 'category_id', 'account', 'account_id', 'to_account', 'to_account_id',
        'date', 'merchant', 'note', 'tags', 'is_reimbursable', 'currency', 'rate', 'status', 'create_accounts']),
    }),
  },
  {
    name: 'add_bill_from_text',
    description: '用一句话记账（自然语言识别，如 "午饭 35 元，打车 26.5 元"）。默认直接入库；uncertain 时可传 confirm=false 只返回草稿 + draft_token。',
    inputSchema: {
      type: 'object',
      properties: {
        text: str('账单文字，如 "午饭 35 元，打车 26.5 元"'),
        confirm: bool('是否直接入库，默认 true；false 时只返回草稿（drafts + draft_token）'),
        default_account: str('识别结果没有账户时使用的账户名，缺省用账本第一个账户'),
      },
      required: ['text'],
    },
    request: (a) => ({
      method: 'POST', path: '/ai/bill',
      body: { text: a.text, confirm: a.confirm !== false, default_account: a.default_account },
    }),
  },
  {
    name: 'add_bill_from_image',
    description: '用账单截图记账（视觉模型识别）。可传 image_data_url（dataURL）或 attachment_id（先 upload_attachment 上传得到）。默认直接入库；未配置视觉模型时会降级为规则解析。',
    inputSchema: {
      type: 'object',
      properties: {
        image_data_url: str('图片 dataURL，例如 data:image/png;base64,iVBOR...'),
        attachment_id: num('已上传附件的 id（与 image_data_url 二选一）'),
        text: str('可选补充文字'),
        confirm: bool('是否直接入库，默认 true'),
        default_account: str('识别结果没有账户时使用的账户名'),
      },
      required: [],
    },
    validate: (a) => (!a.image_data_url && !a.attachment_id) ? '需要 image_data_url 或 attachment_id' : null,
    request: (a) => {
      const body = { text: a.text || '', confirm: a.confirm !== false, default_account: a.default_account };
      if (a.attachment_id) body.attachment_ids = [Number(a.attachment_id)];
      else body.images = [a.image_data_url];
      return { method: 'POST', path: '/ai/bill', body };
    },
  },
  {
    name: 'confirm_bill_draft',
    description: '确认之前 add_bill_from_text / add_bill_from_image（confirm=false）返回的草稿。可用 items 覆盖草稿条目后入库。',
    inputSchema: {
      type: 'object',
      properties: {
        draft_token: str('草稿令牌（dr_ 开头）'),
        items: { type: 'array', description: '可选：覆盖草稿条目（每项字段同 recognize 返回的 drafts）', items: { type: 'object' } },
        default_account: str('缺省账户名'),
      },
      required: ['draft_token'],
    },
    request: (a) => ({
      method: 'POST', path: '/ai/bill/confirm',
      body: { draft_token: a.draft_token, items: a.items, default_account: a.default_account },
    }),
  },
  {
    name: 'list_transactions',
    description: '查询交易列表（可按日期/类型/分类/账户/关键字/报销状态过滤），返回分页、小计和每笔明细。',
    inputSchema: {
      type: 'object',
      properties: {
        month: str('月份 YYYY-MM（与 from/to 二选一）'),
        from: str('起始日期 YYYY-MM-DD'),
        to: str('结束日期 YYYY-MM-DD'),
        type: str('交易类型（expense/income/transfer 等，或中文）'),
        kind: str('收支大类：income 或 expense'),
        category: str('分类名（含子分类）'),
        account: str('账户名'),
        q: str('关键字（备注/商家/分类/账户）'),
        min_amount: num('最小金额（元）'),
        max_amount: num('最大金额（元）'),
        reimbursable: str('报销状态：yes 待报销 / done 已报销 / no 未标记报销'),
        sort: str('排序：date_desc（默认）/ date_asc / amount_desc / amount_asc'),
        limit: num('每页条数，默认 20，最大 200'),
        page: num('页码，默认 1'),
      },
      required: [],
    },
    request: (a) => ({
      method: 'GET', path: '/transactions',
      query: pick(a, ['month', 'from', 'to', 'type', 'kind', 'category', 'account', 'q', 'min_amount', 'max_amount', 'reimbursable', 'sort', 'limit', 'page']),
    }),
  },
  {
    name: 'get_transaction',
    description: '按 id 查单笔交易详情（含标签与已关联截图）。',
    inputSchema: { type: 'object', properties: { id: num('交易 id') }, required: ['id'] },
    request: (a) => ({ method: 'GET', path: `/transactions/${encodeURIComponent(a.id)}` }),
  },
  {
    name: 'update_transaction',
    description: '修改一笔交易的部分字段（分类/账户/金额/备注/商家/日期/类型/标签/报销标记）。只传要改的字段。',
    inputSchema: {
      type: 'object',
      properties: {
        id: num('交易 id'),
        type: str('新的交易类型'),
        amount: num('新金额（元）'),
        category: str('新分类名（传空字符串可清除分类）'),
        account: str('新账户名'),
        to_account: str('新转入账户（转账用）'),
        date: str('新日期 YYYY-MM-DD'),
        merchant: str('新商家'),
        note: str('新备注'),
        tags: str('新标签（空格或逗号分隔；传空字符串清除）'),
        is_reimbursable: bool('是否待报销'),
        currency: str('新币种'),
        rate: num('新汇率'),
        status: str('状态：cleared 或 pending'),
      },
      required: ['id'],
    },
    request: (a) => ({
      method: 'PATCH', path: `/transactions/${encodeURIComponent(a.id)}`,
      body: pick(a, ['type', 'amount', 'category', 'category_id', 'account', 'account_id', 'to_account', 'to_account_id',
        'date', 'merchant', 'note', 'tags', 'is_reimbursable', 'currency', 'rate', 'status', 'create_accounts']),
    }),
  },
  {
    name: 'delete_transaction',
    description: '删除（软删除）一笔交易。',
    inputSchema: { type: 'object', properties: { id: num('交易 id') }, required: ['id'] },
    request: (a) => ({ method: 'DELETE', path: `/transactions/${encodeURIComponent(a.id)}` }),
  },
  {
    name: 'mark_transaction_reimbursed',
    description: '把一笔「待报销」的记录标记为已报销（会生成一笔报销入账交易）。',
    inputSchema: {
      type: 'object',
      properties: { id: num('交易 id'), account: str('报销入账账户名（可选）') },
      required: ['id'],
    },
    request: (a) => ({ method: 'POST', path: `/transactions/${encodeURIComponent(a.id)}/reimburse`, body: pick(a, ['account', 'account_id']) }),
  },
  {
    name: 'list_recent_transactions',
    description: '最近 N 笔记账（含已关联的账单截图），适合确认"刚才那笔记上了吗"。',
    inputSchema: { type: 'object', properties: { limit: num('条数，默认 10，最大 50') }, required: [] },
    request: (a) => ({ method: 'GET', path: '/transactions/recent', query: pick(a, ['limit']) }),
  },
  {
    name: 'get_summary',
    description: '区间收支汇总：收入/支出/结余/笔数/日均支出。缺省为当月。',
    inputSchema: {
      type: 'object',
      properties: { month: str('月份 YYYY-MM'), from: str('起始日期 YYYY-MM-DD'), to: str('结束日期 YYYY-MM-DD') },
      required: [],
    },
    request: (a) => ({ method: 'GET', path: '/summary', query: pick(a, ['month', 'from', 'to']) }),
  },
  {
    name: 'get_category_breakdown',
    description: '区间分类构成（各分类金额、占比、笔数）。缺省为当月支出。',
    inputSchema: {
      type: 'object',
      properties: {
        month: str('月份 YYYY-MM'), from: str('起始日期'), to: str('结束日期'),
        kind: str('expense（默认）或 income'),
      },
      required: [],
    },
    request: (a) => ({ method: 'GET', path: '/stats/categories', query: pick(a, ['month', 'from', 'to', 'kind']) }),
  },
  {
    name: 'get_trend',
    description: '最近 N 个月收支趋势（默认 6 个月）。',
    inputSchema: { type: 'object', properties: { months: num('月数，1-24，默认 6') }, required: [] },
    request: (a) => ({ method: 'GET', path: '/stats/trend', query: pick(a, ['months']) }),
  },
  {
    name: 'list_accounts',
    description: '账户列表及余额、资产/负债/净资产汇总。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    request: () => ({ method: 'GET', path: '/accounts' }),
  },
  {
    name: 'list_categories',
    description: '分类列表（含路径，如 "交通/打车"），用于记账前确认分类名。',
    inputSchema: { type: 'object', properties: { kind: str('expense 或 income，缺省全部') }, required: [] },
    request: (a) => ({ method: 'GET', path: '/categories', query: pick(a, ['kind']) }),
  },
  {
    name: 'list_budgets',
    description: '预算列表及本期已用/剩余/进度。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    request: () => ({ method: 'GET', path: '/budgets' }),
  },
  {
    name: 'list_subscriptions',
    description: '订阅扣费列表（月均/年合计、下次扣费日）与统计。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    request: () => ({ method: 'GET', path: '/subscriptions' }),
  },
  {
    name: 'list_debts',
    description: '借贷台账（未结清借贷余额汇总）。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    request: () => ({ method: 'GET', path: '/debts' }),
  },
  {
    name: 'list_goals',
    description: '储蓄目标列表及进度。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    request: () => ({ method: 'GET', path: '/goals' }),
  },
  {
    name: 'list_recurring',
    description: '周期账单规则（房租/工资等固定收支）及下次执行日。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    request: () => ({ method: 'GET', path: '/recurring' }),
  },
  {
    name: 'add_transactions_batch',
    description: '批量记账（一次最多 100 笔，逐条返回错误）。items 每项字段同 add_transaction（amount 必填）。',
    inputSchema: {
      type: 'object',
      properties: {
        items: { type: 'array', description: '交易数组，每项字段同 add_transaction', items: { type: 'object' } },
      },
      required: ['items'],
    },
    request: (a) => ({ method: 'POST', path: '/transactions/batch', body: { items: a.items } }),
  },
  {
    name: 'upload_attachment',
    description: '上传一张图片（收据/账单截图）作为附件，返回附件 id。传 transaction_id 可同时关联到该笔交易；不传则之后用 attach_image_to_transaction 关联。',
    inputSchema: {
      type: 'object',
      properties: {
        data_url: str('图片 dataURL（data:image/...;base64,...）'),
        transaction_id: num('可选：立即关联到的交易 id'),
        name: str('可选：文件名'),
      },
      required: ['data_url'],
    },
    request: (a) => ({
      method: 'POST', path: '/attachments',
      body: pick({ data_url: a.data_url, txn_id: a.transaction_id, name: a.name }, ['data_url', 'txn_id', 'name']),
    }),
  },
  {
    name: 'attach_image_to_transaction',
    description: '把已上传的附件（upload_attachment 返回的 id）关联到一笔交易。',
    inputSchema: {
      type: 'object',
      properties: { transaction_id: num('交易 id'), attachment_id: num('附件 id') },
      required: ['transaction_id', 'attachment_id'],
    },
    request: (a) => ({ method: 'POST', path: `/transactions/${encodeURIComponent(a.transaction_id)}/attachments`, body: { attachment_id: a.attachment_id } }),
  },
  {
    name: 'get_attachment',
    description: '取回某张账单截图（返回图片 + 元数据）。',
    inputSchema: { type: 'object', properties: { id: num('附件 id') }, required: ['id'] },
    binary: true,
    binaryPath: (a) => `/attachments/${encodeURIComponent(a.id)}`,
  },
  {
    name: 'list_members',
    description: '账本成员列表（user_id、用户名、显示名、角色）。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    request: () => ({ method: 'GET', path: '/members' }),
  },
  {
    name: 'get_daily',
    description: '区间每日收支（按日汇总）。缺省为当月。',
    inputSchema: {
      type: 'object',
      properties: { month: str('月份 YYYY-MM'), from: str('起始日期 YYYY-MM-DD'), to: str('结束日期 YYYY-MM-DD') },
      required: [],
    },
    request: (a) => ({ method: 'GET', path: '/stats/daily', query: pick(a, ['month', 'from', 'to']) }),
  },
  {
    name: 'create_account',
    description: '新建账户。type 默认 cash；initial_balance 单位元（可为负）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: str('账户名称'),
        type: str('类型：cash/debit/credit/virtual/prepaid/investment/receivable/payable/loan/other'),
        icon: str('图标 emoji'), currency: str('币种，默认 CNY'),
        initial_balance: num('初始余额（元，可为负）'), credit_limit: num('信用额度（元）'),
        bill_day: num('账单日'), due_day: num('还款日'), institution: str('开户机构'), note: str('备注'),
        include_in_net: bool('是否计入净资产，默认 true'),
      },
      required: ['name'],
    },
    request: (a) => ({ method: 'POST', path: '/accounts', body: pick(a, ['name', 'type', 'icon', 'currency', 'initial_balance', 'credit_limit', 'bill_day', 'due_day', 'institution', 'note', 'include_in_net']) }),
  },
  {
    name: 'update_account',
    description: '修改账户部分字段（名称/类型/图标/初始余额/额度/账单日/备注/是否计入净资产/是否归档等）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: num('账户 id'), name: str('名称'), type: str('类型'), icon: str('图标'), currency: str('币种'),
        initial_balance: num('初始余额（元）'), credit_limit: num('额度（元）'),
        bill_day: num('账单日'), due_day: num('还款日'), institution: str('机构'), note: str('备注'),
        include_in_net: bool('计入净资产'), is_archived: bool('归档'),
      },
      required: ['id'],
    },
    request: (a) => ({ method: 'PATCH', path: `/accounts/${encodeURIComponent(a.id)}`, body: pick(a, ['name', 'type', 'icon', 'currency', 'initial_balance', 'credit_limit', 'bill_day', 'due_day', 'institution', 'note', 'include_in_net', 'is_archived']) }),
  },
  {
    name: 'create_category',
    description: '新建自定义分类；可用 parent/parent_id 建子分类。',
    inputSchema: {
      type: 'object',
      properties: {
        name: str('分类名称'), kind: str('expense 或 income，默认 expense'),
        parent: str('父分类名称/路径（可选）'), parent_id: num('父分类 id（可选）'),
        icon: str('图标 emoji'), color: str('颜色 #rrggbb'),
      },
      required: ['name'],
    },
    request: (a) => ({ method: 'POST', path: '/categories', body: pick(a, ['name', 'kind', 'parent', 'parent_id', 'icon', 'color']) }),
  },
  {
    name: 'update_category',
    description: '修改自定义分类的名称/图标/颜色（系统内置分类不可改）。',
    inputSchema: {
      type: 'object',
      properties: { id: num('分类 id'), name: str('名称'), icon: str('图标'), color: str('颜色') },
      required: ['id'],
    },
    request: (a) => ({ method: 'PATCH', path: `/categories/${encodeURIComponent(a.id)}`, body: pick(a, ['name', 'icon', 'color']) }),
  },
  {
    name: 'create_budget',
    description: '新建预算：scope=overall 总预算；category 分类预算（需 category 或 category_id）；account 账户预算（需 account 或 account_id）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: str('预算名称'), amount: num('预算金额（元）'),
        scope: str('overall（默认）/ category / account'),
        category: str('分类名（scope=category 时）'), category_id: num('分类 id'),
        account: str('账户名（scope=account 时）'), account_id: num('账户 id'),
        period: str('monthly（默认）/ yearly / weekly / custom'),
        trigger_type: str('expense（默认）或 income'), rollover: bool('是否结转'),
        alert_pct: num('预警百分比，默认 80'),
        start_date: str('自定义开始日 YYYY-MM-DD'), end_date: str('自定义结束日 YYYY-MM-DD'),
      },
      required: ['name', 'amount'],
    },
    request: (a) => ({ method: 'POST', path: '/budgets', body: pick(a, ['name', 'amount', 'scope', 'category', 'category_id', 'account', 'account_id', 'period', 'trigger_type', 'rollover', 'alert_pct', 'start_date', 'end_date']) }),
  },
  {
    name: 'update_budget',
    description: '修改预算（金额/周期/启停等）；is_active=false 可停用。',
    inputSchema: {
      type: 'object',
      properties: {
        id: num('预算 id'), name: str('名称'), amount: num('金额（元）'),
        scope: str('overall / category / account'), category: str('分类名'), category_id: num('分类 id'),
        account: str('账户名'), account_id: num('账户 id'), period: str('周期'),
        trigger_type: str('expense/income'), rollover: bool('结转'), alert_pct: num('预警百分比'),
        start_date: str('开始日期'), end_date: str('结束日期'), is_active: bool('是否启用'),
      },
      required: ['id'],
    },
    request: (a) => ({ method: 'PATCH', path: `/budgets/${encodeURIComponent(a.id)}`, body: pick(a, ['name', 'amount', 'scope', 'category', 'category_id', 'account', 'account_id', 'period', 'trigger_type', 'rollover', 'alert_pct', 'start_date', 'end_date', 'is_active']) }),
  },
  {
    name: 'create_goal',
    description: '新建储蓄目标（target 目标金额，单位元）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: str('目标名称'), target: num('目标金额（元）'), saved: num('已存金额（元），默认 0'),
        account: str('关联账户名'), target_date: str('目标日期 YYYY-MM-DD'),
        icon: str('图标 emoji'), note: str('备注'),
      },
      required: ['name', 'target'],
    },
    request: (a) => ({ method: 'POST', path: '/goals', body: pick(a, ['name', 'target', 'saved', 'account', 'target_date', 'icon', 'note']) }),
  },
  {
    name: 'update_goal',
    description: '修改储蓄目标（名称/目标金额/目标日期/状态/备注等）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: num('目标 id'), name: str('名称'), target: num('目标金额（元）'),
        target_date: str('目标日期 YYYY-MM-DD'), icon: str('图标'), note: str('备注'),
        status: str('active 或 done'), account: str('关联账户名'),
      },
      required: ['id'],
    },
    request: (a) => ({ method: 'PATCH', path: `/goals/${encodeURIComponent(a.id)}`, body: pick(a, ['name', 'target', 'target_date', 'icon', 'note', 'status', 'account']) }),
  },
  {
    name: 'deposit_to_goal',
    description: '给储蓄目标存入（正数）或取出（负数）金额；create_txn=true 同时生成一笔收支流水（需 account）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: num('目标 id'), amount: num('金额（元；正数存入，负数取出）'),
        create_txn: bool('是否生成流水'), account: str('账户名（生成流水用）'), date: str('流水日期 YYYY-MM-DD'),
      },
      required: ['id', 'amount'],
    },
    request: (a) => ({ method: 'POST', path: `/goals/${encodeURIComponent(a.id)}/deposit`, body: pick(a, ['amount', 'create_txn', 'account', 'date']) }),
  },
  {
    name: 'create_subscription',
    description: '新建订阅扣费（Netflix/云盘/服务器等）。amount 为每期金额（元），cycle 可为 weekly/monthly/quarterly/half_yearly/yearly，cycle_n 为每 N 期。',
    inputSchema: {
      type: 'object',
      properties: {
        name: str('订阅名称'), amount: num('每期金额（元）'),
        cycle: str('周期：weekly/monthly/quarterly/half_yearly/yearly，默认 monthly'),
        cycle_n: num('每几期一次，默认 1'),
        next_charge_at: str('下次扣费日 YYYY-MM-DD'), status: str('active（默认）/ trial / paused'),
        trial_ends_on: str('试用结束日 YYYY-MM-DD'), auto_renew: bool('到期自动记账，默认 true'),
        reminder_days: num('提前提醒天数，默认 3'), icon: str('图标 emoji'), plan: str('套餐名'),
        account: str('扣费账户名'), category: str('分类名'), note: str('备注'),
        anchor_day: num('扣费日（几号）'), anchor_month: num('扣费月（几月）'),
      },
      required: ['name', 'amount'],
    },
    request: (a) => ({ method: 'POST', path: '/subscriptions', body: pick(a, ['name', 'amount', 'cycle', 'cycle_n', 'next_charge_at', 'status', 'trial_ends_on', 'auto_renew', 'reminder_days', 'icon', 'plan', 'account', 'category', 'note', 'anchor_day', 'anchor_month']) }),
  },
  {
    name: 'update_subscription',
    description: '修改订阅（名称/金额/周期/下次扣费日/状态/自动记账等）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: num('订阅 id'), name: str('名称'), amount: num('每期金额（元）'), cycle: str('周期'), cycle_n: num('每几期一次'),
        next_charge_at: str('下次扣费日'), status: str('active / trial / paused'), trial_ends_on: str('试用结束日'),
        auto_renew: bool('自动记账'), reminder_days: num('提前提醒天数'), icon: str('图标'), plan: str('套餐名'),
        account: str('扣费账户名'), category: str('分类名'), note: str('备注'),
      },
      required: ['id'],
    },
    request: (a) => ({ method: 'PATCH', path: `/subscriptions/${encodeURIComponent(a.id)}`, body: pick(a, ['name', 'amount', 'cycle', 'cycle_n', 'next_charge_at', 'status', 'trial_ends_on', 'auto_renew', 'reminder_days', 'icon', 'plan', 'account', 'category', 'note']) }),
  },
  {
    name: 'create_recurring',
    description: '新建周期账单规则（房租/工资等固定收支）。items 每项 {type, amount, category, account, note}；也可用顶层 amount/type/category/account 建单一条目。',
    inputSchema: {
      type: 'object',
      properties: {
        name: str('规则名称'), frequency: str('daily / weekly / monthly（默认）/ yearly'),
        interval_n: num('每几期一次，默认 1'), day_of_month: num('每月几号（可选）'),
        next_run_at: str('下次执行日 YYYY-MM-DD，缺省今天'), auto_post: bool('到期自动记账，默认 true'),
        items: { type: 'array', description: '条目数组：{type, amount, category?, account?, note?}', items: { type: 'object' } },
        amount: num('单条目金额（元）'), type: str('单条目类型'), category: str('单条目分类名'), account: str('单条目账户名'),
      },
      required: ['name'],
    },
    request: (a) => ({ method: 'POST', path: '/recurring', body: pick(a, ['name', 'frequency', 'interval_n', 'day_of_month', 'next_run_at', 'auto_post', 'items', 'amount', 'type', 'category', 'account']) }),
  },
  {
    name: 'update_recurring',
    description: '修改周期账单规则（名称/周期/启停/下次执行日；传 items 可替换条目）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: num('规则 id'), name: str('名称'), frequency: str('周期'), interval_n: num('每几期一次'),
        day_of_month: num('每月几号'), next_run_at: str('下次执行日 YYYY-MM-DD'),
        auto_post: bool('自动记账'), is_active: bool('是否启用'),
        items: { type: 'array', description: '新的条目数组', items: { type: 'object' } },
      },
      required: ['id'],
    },
    request: (a) => ({ method: 'PATCH', path: `/recurring/${encodeURIComponent(a.id)}`, body: pick(a, ['name', 'frequency', 'interval_n', 'day_of_month', 'next_run_at', 'auto_post', 'is_active', 'items']) }),
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

// 写入类工具自动补上可选幂等键参数
for (const t of TOOLS) {
  if (t.binary || !t.inputSchema || !t.inputSchema.properties) continue;
  let plan = null;
  try { plan = t.request ? t.request({}) : null; } catch { plan = null; }
  if (plan && plan.method !== 'GET') {
    t.inputSchema.properties.idempotency_key = str('可选幂等键（写入类）：相同 key 在 24 小时内重放首次结果，防止重试重复写入');
  }
}

function pick(obj, keys) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') out[k] = obj[k];
  }
  return out;
}

/* ------------------------------- 内部调用 ------------------------------- */

async function callLocalApi(req, tool, args) {
  const plan = tool.request(args);
  const url = new URL(`http://127.0.0.1:${req.socket.localPort}/api/open${plan.path}`);
  if (plan.query) {
    for (const [k, v] of Object.entries(plan.query)) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, String(v));
    }
  }
  const headers = { Accept: 'application/json' };
  if (req.headers.authorization) headers.Authorization = String(req.headers.authorization);
  if (args && typeof args.idempotency_key === 'string' && args.idempotency_key.trim()) {
    headers['Idempotency-Key'] = args.idempotency_key.trim().slice(0, 128);
  }
  const init = { method: plan.method, headers };
  if (plan.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(plan.body);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  init.signal = ctrl.signal;
  try {
    const r = await fetch(url, init);
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { ok: r.ok, raw: text.slice(0, 4000) }; }
    return { status: r.status, data };
  } catch (e) {
    return { status: 0, data: { ok: false, code: 'UPSTREAM_FAILED', error: `内部调用失败：${e.message}` } };
  } finally {
    clearTimeout(timer);
  }
}

async function callLocalBinary(req, path) {
  const url = new URL(`http://127.0.0.1:${req.socket.localPort}/api/open${path}`);
  const headers = {};
  if (req.headers.authorization) headers.Authorization = String(req.headers.authorization);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const r = await fetch(url, { headers, signal: ctrl.signal });
    const ct = r.headers.get('content-type') || 'application/octet-stream';
    if (!r.ok || ct.includes('application/json')) {
      const text = await r.text();
      let data;
      try { data = JSON.parse(text); } catch { data = { ok: false, error: text.slice(0, 300) }; }
      return { ok: false, status: r.status, data };
    }
    const buf = Buffer.from(await r.arrayBuffer());
    return { ok: true, status: r.status, mime: ct.split(';')[0], b64: buf.toString('base64'), size: buf.length };
  } catch (e) {
    return { ok: false, status: 0, data: { ok: false, code: 'UPSTREAM_FAILED', error: `内部调用失败：${e.message}` } };
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------- JSON-RPC ------------------------------- */

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({
  jsonrpc: '2.0',
  id: id === undefined ? null : id,
  error: { code, message },
});

async function handleMessage(req, msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return rpcError(null, -32600, 'Invalid Request');
  }
  const hasId = msg.id !== undefined && msg.id !== null;
  const method = msg.method;
  if (typeof method !== 'string' || msg.jsonrpc !== '2.0') {
    return hasId ? rpcError(msg.id, -32600, 'Invalid Request') : null;
  }
  const params = msg.params || {};

  if (method === 'initialize') {
    const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
    const version = SUPPORTED_VERSIONS.includes(requested) ? requested : DEFAULT_VERSION;
    return rpcResult(msg.id, {
      protocolVersion: version,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions: INSTRUCTIONS,
    });
  }

  if (method.startsWith('notifications/')) return null;
  if (!hasId) return null; // 其它通知：无需响应

  if (method === 'ping') return rpcResult(msg.id, {});

  if (method === 'tools/list') {
    return rpcResult(msg.id, {
      tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    });
  }

  if (method === 'tools/call') {
    const name = params.name;
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    const tool = TOOL_MAP.get(name);
    if (!tool) return rpcError(msg.id, -32602, `Unknown tool: ${String(name)}`);
    const required = (tool.inputSchema && tool.inputSchema.required) || [];
    const missing = required.filter((k) => args[k] === undefined || args[k] === null || args[k] === '');
    if (missing.length) {
      return rpcResult(msg.id, { content: [{ type: 'text', text: `缺少必填参数：${missing.join('、')}` }], isError: true });
    }
    if (tool.validate) {
      const verr = tool.validate(args);
      if (verr) return rpcResult(msg.id, { content: [{ type: 'text', text: verr }], isError: true });
    }
    if (tool.binary) {
      try {
        const r = await callLocalBinary(req, tool.binaryPath(args));
        if (!r.ok) return rpcResult(msg.id, { content: [{ type: 'text', text: JSON.stringify(r.data) }], isError: true });
        return rpcResult(msg.id, {
          content: [
            { type: 'image', data: r.b64, mimeType: r.mime },
            { type: 'text', text: JSON.stringify({ ok: true, id: Number(args.id), mime: r.mime, size: r.size }) },
          ],
          isError: false,
        });
      } catch (e) {
        return rpcResult(msg.id, { content: [{ type: 'text', text: `工具执行失败：${e.message}` }], isError: true });
      }
    }
    try {
      const { status, data } = await callLocalApi(req, tool, args);
      const isError = status >= 400 || (data && data.ok === false);
      return rpcResult(msg.id, {
        content: [{ type: 'text', text: JSON.stringify(data) }],
        isError: !!isError,
      });
    } catch (e) {
      return rpcResult(msg.id, { content: [{ type: 'text', text: `工具执行失败：${e.message}` }], isError: true });
    }
  }

  return rpcError(msg.id, -32601, `Method not found: ${method}`);
}

/* ------------------------------- 路由 ------------------------------- */

router.post('/', async (req, res) => {
  try {
    const body = req.body;
    if (Array.isArray(body)) {
      const out = [];
      for (const m of body) {
        const r = await handleMessage(req, m);
        if (r) out.push(r);
      }
      if (!out.length) return res.status(202).end();
      return res.json(out);
    }
    const r = await handleMessage(req, body);
    if (!r) return res.status(202).end();
    return res.json(r);
  } catch (e) {
    return res.status(500).json(rpcError(null, -32603, `Internal error: ${e.message}`));
  }
});

router.get('/', (req, res) => {
  res.setHeader('Allow', 'POST, DELETE');
  res.status(405).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'GET stream not supported' } });
});

router.delete('/', (req, res) => {
  res.status(204).end();
});

module.exports = router;
