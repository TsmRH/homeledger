'use strict';
/**
 * 开放 API v2：供小龙虾（OpenClaw / PicoClaw）、DSH（MCP）、快捷指令等外部工具调用。
 *
 * 鉴权：Authorization: Bearer <令牌>（在「设置 → 开放 API」中创建，库里只存 SHA-256 摘要）
 * 权限：令牌 scopes（read / read,write）× 账本成员角色（viewer 只读 / member 及以上可写）
 * 本路由挂在全局 CSRF 中间件之前，不走会话。
 *
 * 约定：
 *  - 成功：{ ok: true, ...字段 }
 *  - 失败：{ ok: false, code: 'ERROR_CODE', error: '人类可读信息' } + 合适的 HTTP 状态码
 *  - 写入接口支持 Idempotency-Key 请求头（24h 内相同 key 重放首次结果）
 *  - 读接口支持 month 或 from/to（YYYY-MM-DD）；金额单位：分（*_cents）/ 元（amount）
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const express = require('express');
const { all, get, run, nowStr, todayStr, TXN_TYPES, TXN_TYPE_MAP, ACCOUNT_TYPE_MAP, getSetting, recalcBalances } = require('../db');
const auth = require('../lib/auth');
const ai = require('../lib/ai');
const txn = require('../lib/txn');
const fd = require('../lib/formdata');
const att = require('../lib/attachments');
const subs = require('../lib/subscriptions');
const sch = require('../lib/scheduler');

const router = express.Router();

/* ------------------------------- 令牌工具 -------------------------------- */

function hashToken(plain) {
  return crypto.createHash('sha256').update(String(plain)).digest('hex');
}

/** 生成新令牌：hl_ + 24 字节随机数的 base64url（约 32 字符） */
function mintToken() {
  return 'hl_' + crypto.randomBytes(24).toString('base64url');
}

/* ------------------------------- 错误响应 -------------------------------- */

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function fail(res, status, code, message, extra) {
  return res.status(status).json({ ok: false, code, error: message, ...(extra || {}) });
}

function handleError(res, e) {
  if (e instanceof ApiError) return fail(res, e.status, e.code, e.message);
  return fail(res, 400, 'BAD_REQUEST', e.message || '请求失败');
}

/* ------------------------------- 鉴权中间件 ------------------------------- */

function requireToken(req, res, next) {
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
  const plain = m ? m[1].trim() : '';
  if (!plain) return fail(res, 401, 'UNAUTHORIZED', '缺少 Bearer 令牌（Authorization: Bearer <令牌>）');

  const row = get(
    `SELECT t.*, u.username FROM api_tokens t JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = ? AND t.revoked_at IS NULL`,
    hashToken(plain)
  );
  if (!row) return fail(res, 401, 'INVALID_TOKEN', '令牌无效或已吊销');

  const ledgerId = Number(row.ledger_id) ||
    Number(get('SELECT ledger_id FROM ledger_members WHERE user_id = ? ORDER BY ledger_id LIMIT 1', row.user_id)?.ledger_id) ||
    0;
  if (!ledgerId) return fail(res, 403, 'NO_LEDGER', '该令牌未绑定账本，且用户名下没有可用账本');

  const mem = get('SELECT role FROM ledger_members WHERE ledger_id = ? AND user_id = ?', ledgerId, row.user_id);
  if (!mem) return fail(res, 403, 'NOT_MEMBER', '令牌所属用户已不在该账本中');

  const scopes = String(row.scopes || 'read,write')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const role = String(mem.role);
  const canWrite = scopes.includes('write') && auth.canWrite(role);

  req.openAuth = {
    userId: Number(row.user_id), username: row.username, ledgerId,
    tokenId: Number(row.id), tokenName: row.name,
    scopes, role, canWrite,
  };
  run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', nowStr(), row.id);
  next();
}

function requireWrite(req, res, next) {
  if (req.openAuth.canWrite) return next();
  if (!auth.canWrite(req.openAuth.role)) {
    return fail(res, 403, 'READ_ONLY', '你在该账本中只有只读权限，不能写入');
  }
  return fail(res, 403, 'TOKEN_READ_ONLY', '该令牌只有只读权限（scopes=read），请换成读写令牌');
}

/* ------------------------------- 限流 / 幂等 ------------------------------- */

const rateBuckets = new Map(); // tokenId -> { start, count }

function rateLimit(req, res, next) {
  const limit = Math.max(10, Number(process.env.OPEN_API_RATE_LIMIT) || 120);
  const now = Date.now();
  const prev = rateBuckets.get(req.openAuth.tokenId);
  const cur = (!prev || now - prev.start > 60000) ? { start: now, count: 0 } : prev;
  cur.count += 1;
  rateBuckets.set(req.openAuth.tokenId, cur);
  res.setHeader('X-RateLimit-Limit', String(limit));
  res.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - cur.count)));
  if (cur.count > limit) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((60000 - (now - cur.start)) / 1000))));
    return fail(res, 429, 'RATE_LIMITED', '请求过于频繁，请稍后再试');
  }
  next();
}

function idempotency(req, res, next) {
  if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) return next();
  if (req.path === '/mcp' || req.path.startsWith('/mcp/')) return next();
  const rawKey = String(req.headers['idempotency-key'] || '').trim().slice(0, 128);
  if (!rawKey) return next();
  // 幂等键按「方法 + 完整路径（含查询串）」隔离，避免不同接口复用同一 key 时重放错误响应
  const key = `${req.method} ${req.originalUrl || req.url}::${rawKey}`.slice(0, 260);
  const { ledgerId, tokenId } = req.openAuth;
  const hit = get(
    'SELECT status, body FROM api_idempotency WHERE ledger_id = ? AND token_id = ? AND key = ?',
    ledgerId, tokenId, key
  );
  if (hit) {
    res.setHeader('Idempotent-Replayed', 'true');
    return res.status(hit.status).json(JSON.parse(hit.body));
  }
  const origJson = res.json.bind(res);
  res.json = (payload) => {
    try {
      if (res.statusCode && res.statusCode < 500) {
        run(
          `INSERT OR REPLACE INTO api_idempotency (ledger_id, token_id, key, status, body, created_at)
           VALUES (?,?,?,?,?,?)`,
          ledgerId, tokenId, key, res.statusCode, JSON.stringify(payload), nowStr()
        );
        run('DELETE FROM api_idempotency WHERE created_at < ?', nowStr(new Date(Date.now() - 24 * 3600 * 1000)));
      }
    } catch { /* 幂等落库失败不影响本次响应 */ }
    return origJson(payload);
  };
  next();
}

router.use(requireToken);
router.use(rateLimit);
router.use(idempotency);

/* ------------------------------- 名称解析 -------------------------------- */

/** 中文/英文别名 → 标准 type key */
const TYPE_ALIASES = (() => {
  const map = {};
  for (const t of TXN_TYPES) { map[t.key] = t.key; map[t.label] = t.key; }
  Object.assign(map, {
    支出: 'expense', 收入: 'income', 转账: 'transfer', 借出: 'lend', 借入: 'borrow',
    还款: 'repay_pay', 报销: 'reimburse', 退款: 'refund', 手续费: 'fee', 利息: 'interest',
    投资买入: 'invest_buy', 投资卖出: 'invest_sell',
  });
  return map;
})();

function normType(v, fallback = null) {
  const s = String(v === undefined || v === null ? '' : v).trim();
  if (!s) return fallback;
  return TYPE_ALIASES[s] || TYPE_ALIASES[s.toLowerCase()] || null;
}

function resolveCategory(ledgerId, value, kind) {
  const s = String(value === undefined || value === null ? '' : value).trim();
  if (!s) return null;
  const cats = fd.flatCategories(ledgerId);
  if (/^\d+$/.test(s)) {
    const byId = cats.find((c) => Number(c.id) === Number(s));
    if (byId) return byId;
  }
  const lower = s.toLowerCase();
  return (
    cats.find((c) => c.path.toLowerCase() === lower) ||
    cats.find((c) => c.name.toLowerCase() === lower && (!kind || c.kind === kind)) ||
    cats.find((c) => c.name.toLowerCase() === lower) ||
    null
  );
}

/** 只接受账本内现有的分类 id；无效则返回 null */
function validCategoryId(ledgerId, id) {
  const n = Number(id);
  if (!n) return null;
  const c = get('SELECT id FROM categories WHERE id = ? AND (ledger_id IS NULL OR ledger_id = ?)', n, ledgerId);
  return c ? Number(c.id) : null;
}

function resolveAccount(ledgerId, value, { autoCreate = true, created = null } = {}) {
  const s = String(value === undefined || value === null ? '' : value).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const a = get('SELECT id FROM accounts WHERE id = ? AND ledger_id = ? AND is_archived = 0', Number(s), ledgerId);
    if (a) return Number(a.id);
  }
  const acc = fd.accounts(ledgerId).find((a) => a.name === s);
  if (acc) return Number(acc.id);
  if (!autoCreate) return null;
  const info = run(
    `INSERT INTO accounts (ledger_id, name, type, icon, currency, created_at) VALUES (?,?,?,?,?,?)`,
    ledgerId, s.slice(0, 30), 'debit', '🏦', 'CNY', nowStr()
  );
  if (created) created.push(s.slice(0, 30));
  return Number(info.lastInsertRowid);
}

function parseAmount(body) {
  if (body.amount_cents !== undefined && body.amount_cents !== null && body.amount_cents !== '') {
    const c = Math.round(Number(body.amount_cents));
    return Number.isFinite(c) && c > 0 ? c : 0;
  }
  const yuan = Number(body.amount);
  if (!Number.isFinite(yuan) || yuan <= 0) return 0;
  return Math.round(yuan * 100);
}

/** 币种 → 本位币汇率：优先账本内汇率表 SQLite exchange_rates，取不到按 1 */
function rateFor(currency) {
  const cur = String(currency || 'CNY').toUpperCase();
  const base = String(getSetting('site.currency', 'CNY') || 'CNY').toUpperCase();
  if (cur === base) return 1;
  const r1 = get('SELECT rate FROM exchange_rates WHERE base = ? AND quote = ?', cur, base);
  if (r1 && Number(r1.rate) > 0) return Number(r1.rate);
  const r2 = get('SELECT rate FROM exchange_rates WHERE base = ? AND quote = ?', base, cur);
  if (r2 && Number(r2.rate) > 0) return 1 / Number(r2.rate);
  return 1;
}

const ACCOUNT_REQUIRED_TYPES = ['expense', 'income', 'lend', 'borrow', 'repay_pay', 'repay_receive', 'fee', 'interest'];
const TRANSFER_TYPES = ['transfer', 'invest_buy', 'invest_sell'];

function dateStr(v) {
  const s = String(v === undefined || v === null ? '' : v).trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

function resolveRange(q, { defaultMonth = false } = {}) {
  const today = todayStr();
  const month = /^\d{4}-\d{2}$/.test(String(q.month || '')) ? String(q.month) : '';
  if (month) return { from: `${month}-01`, to: `${month}-31` };
  let from = dateStr(q.from);
  let to = dateStr(q.to);
  if (!from && !to && defaultMonth) {
    from = `${today.slice(0, 7)}-01`;
    to = `${today.slice(0, 7)}-31`;
  }
  if (from && !to) to = today;
  if (!from && to) from = `${to.slice(0, 7)}-01`;
  return { from, to };
}

/* ------------------------------ 交易序列化 ------------------------------ */

function publicTxn(t, extras) {
  if (!t) return null;
  const tags = t.tag_names ? String(t.tag_names).split(' ').filter(Boolean) : [];
  return {
    id: Number(t.id),
    type: t.type,
    type_label: t.type_label || TXN_TYPE_MAP[t.type]?.label || t.type,
    amount_cents: Number(t.amount_cents),
    amount: (Number(t.amount_cents) / 100).toFixed(2),
    currency: t.currency,
    rate: Number(t.rate) || 1,
    amount_base_cents: Number(t.amount_base_cents),
    account_id: t.account_id || null,
    account_name: t.account_name || null,
    to_account_id: t.to_account_id || null,
    to_account_name: t.to_account_name || null,
    category_id: t.category_id || null,
    category_name: t.category_name || null,
    category_path: t.category_path || (t.category_name || null),
    txn_date: t.txn_date,
    note: t.note || null,
    merchant: t.merchant || null,
    status: t.status,
    is_reimbursable: !!t.is_reimbursable,
    reimbursed_at: t.reimbursed_at || null,
    source: t.source,
    user_id: t.user_id || null,
    member_name: t.member_name || null,
    tags,
    created_at: t.created_at,
    updated_at: t.updated_at,
    ...(extras || {}),
  };
}

/* =============================== 连通性 =============================== */

router.get('/ping', (req, res) => {
  const a = req.openAuth;
  res.json({
    ok: true,
    app: 'homeledger',
    api_version: 2,
    ledger_id: a.ledgerId,
    user: a.username,
    token: a.tokenName,
    scopes: a.scopes,
    role: a.role,
    can_write: a.canWrite,
    today: todayStr(),
  });
});

/* =============================== 记一笔 =============================== */

/** 把请求体解析成 createTransaction 需要的字段（POST /transactions 与批量共用） */
function buildCreateData(ledgerId, body, createdAccounts) {
  const rawType = body.type === undefined || body.type === null || String(body.type).trim() === ''
    ? 'expense' : normType(body.type);
  if (!rawType) throw new ApiError(400, 'INVALID_TYPE', `未知交易类型：${body.type}（可用类型：${TXN_TYPES.map((t) => t.key).join('/')}）`);
  const type = rawType;

  const amountCents = parseAmount(body);
  if (!amountCents) throw new ApiError(400, 'INVALID_AMOUNT', '金额无效（请传 amount，单位：元，正数）');

  const currency = String(body.currency || 'CNY').toUpperCase().slice(0, 8);
  let rate = Number(body.rate) > 0 ? Number(body.rate) : rateFor(currency);

  const autoCreate = body.create_accounts !== false && body.create_accounts !== 'false' && body.create_accounts !== 0;

  let accountId = null;
  if (body.account_id !== undefined && body.account_id !== null && body.account_id !== '') {
    accountId = resolveAccount(ledgerId, body.account_id, { autoCreate: false });
  } else {
    accountId = resolveAccount(ledgerId, body.account || body.account_name, { autoCreate, created: createdAccounts });
  }
  if (body.account && !accountId && autoCreate === false) {
    throw new ApiError(400, 'UNKNOWN_ACCOUNT', `未找到账户：${body.account}（可传 create_accounts:true 自动创建，或先查 /accounts）`);
  }

  let toAccountId = null;
  if (TRANSFER_TYPES.includes(type)) {
    if (body.to_account_id !== undefined && body.to_account_id !== null && body.to_account_id !== '') {
      toAccountId = resolveAccount(ledgerId, body.to_account_id, { autoCreate: false });
    } else {
      toAccountId = resolveAccount(ledgerId, body.to_account || body.to_account_name, { autoCreate, created: createdAccounts });
    }
    if (!toAccountId) throw new ApiError(400, 'ACCOUNT_REQUIRED', '转账需要提供 to_account（转入账户）');
  }

  if (ACCOUNT_REQUIRED_TYPES.includes(type) && !accountId) {
    throw new ApiError(400, 'ACCOUNT_REQUIRED', `该类型（${type}）需要提供 account（账户名）`);
  }

  let categoryId = null;
  let categoryPath = null;
  if (body.category_id !== undefined && body.category_id !== null && body.category_id !== '') {
    categoryId = validCategoryId(ledgerId, body.category_id);
    if (!categoryId) throw new ApiError(400, 'UNKNOWN_CATEGORY', `未找到分类 id：${body.category_id}`);
  } else if (body.category !== undefined && body.category !== null && String(body.category).trim() !== '') {
    const c = resolveCategory(ledgerId, body.category, fd.kindOf(type));
    if (!c) throw new ApiError(400, 'UNKNOWN_CATEGORY', `未找到分类：${body.category}（可调用 /categories 查看可用分类）`);
    categoryId = Number(c.id);
    categoryPath = c.path;
  }

  let txnDate = todayStr();
  const givenDate = body.date || body.txn_date;
  if (givenDate !== undefined && givenDate !== null && String(givenDate).trim() !== '') {
    txnDate = dateStr(givenDate);
    if (!txnDate) throw new ApiError(400, 'INVALID_DATE', '日期格式应为 YYYY-MM-DD');
  }

  return {
    type,
    amount_cents: amountCents,
    currency,
    rate,
    account_id: accountId,
    to_account_id: toAccountId,
    category_id: categoryId,
    category_path: categoryPath,
    txn_date: txnDate,
    note: body.note || '',
    merchant: body.merchant || '',
    tags: Array.isArray(body.tags) ? body.tags.join(' ') : (body.tags || ''),
    status: body.status === 'pending' ? 'pending' : 'cleared',
    is_reimbursable: body.is_reimbursable ? 1 : 0,
    source: 'api_open',
    ai_json: body.raw ? JSON.stringify(body.raw).slice(0, 4000) : null,
  };
}

router.post('/transactions', requireWrite, (req, res) => {
  const { ledgerId, userId } = req.openAuth;
  const body = req.body || {};
  try {
    const createdAccounts = [];
    const data = buildCreateData(ledgerId, body, createdAccounts);
    const txnId = txn.createTransaction(ledgerId, userId, data);
    auth.audit(req, 'api.txn.create', {
      ledgerId, entity: 'transaction', entityId: txnId,
      detail: `开放API·${req.openAuth.tokenName} 记 ${data.type} ¥${(data.amount_cents / 100).toFixed(2)}`,
    });
    res.json({
      ok: true,
      id: txnId,
      category_resolved: data.category_path,
      accounts_created: createdAccounts,
      transaction: publicTxn(txn.getTransaction(txnId, ledgerId)),
    });
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/transactions/batch', requireWrite, (req, res) => {
  const { ledgerId, userId } = req.openAuth;
  const body = req.body || {};
  const items = Array.isArray(body.items) ? body.items.slice(0, 100) : null;
  if (!items || !items.length) return fail(res, 400, 'BAD_REQUEST', '请提供 items 数组（一次最多 100 笔）');
  const ids = [];
  const errors = [];
  const accountsCreated = [];
  items.forEach((item, index) => {
    try {
      const created = [];
      const data = buildCreateData(ledgerId, item || {}, created);
      const id = txn.createTransaction(ledgerId, userId, data);
      ids.push(id);
      accountsCreated.push(...created);
    } catch (e) {
      errors.push({ index, error: e.message, code: e.code || 'BAD_REQUEST' });
    }
  });
  if (ids.length) {
    auth.audit(req, 'api.txn.batch', {
      ledgerId, detail: `开放API·${req.openAuth.tokenName} 批量记账 ${ids.length} 笔（失败 ${errors.length}）`,
    });
  }
  res.json({ ok: ids.length > 0, created: ids.length, ids, errors, accounts_created: accountsCreated });
});

/* =============================== 查账 / 改账 =============================== */

router.get('/transactions', (req, res) => {
  const { ledgerId } = req.openAuth;
  const q = req.query || {};
  try {
    const f = {};
    if (q.type !== undefined && String(q.type).trim() !== '') {
      const t = normType(q.type);
      if (!t) return fail(res, 400, 'INVALID_TYPE', `未知交易类型：${q.type}`);
      f.type = t;
    }
    if (q.kind === 'income' || q.kind === 'expense') f.kind = q.kind;

    if (q.category_id) f.categoryId = Number(q.category_id) || undefined;
    else if (q.category) {
      const c = resolveCategory(ledgerId, q.category);
      if (!c) return fail(res, 404, 'UNKNOWN_CATEGORY', `未找到分类：${q.category}`);
      f.categoryId = Number(c.id);
    }
    if (q.account_id) f.accountId = Number(q.account_id) || undefined;
    else if (q.account) {
      const acc = fd.accounts(ledgerId).find((a) => a.name === String(q.account).trim());
      if (!acc) return fail(res, 404, 'UNKNOWN_ACCOUNT', `未找到账户：${q.account}`);
      f.accountId = Number(acc.id);
    }
    if (q.member_id) f.memberId = Number(q.member_id) || undefined;
    if (q.tag_id) f.tagId = Number(q.tag_id) || undefined;
    if (q.source) f.source = String(q.source);
    const range = resolveRange(q);
    if (range.from) f.from = range.from;
    if (range.to) f.to = range.to;
    const keyword = q.q !== undefined ? q.q : q.keyword;
    if (keyword !== undefined && String(keyword).trim() !== '') f.keyword = String(keyword).trim().slice(0, 100);
    if (q.min_amount !== undefined && q.min_amount !== '') f.minCents = Math.max(0, Math.round(Number(q.min_amount) * 100) || 0);
    if (q.max_amount !== undefined && q.max_amount !== '') f.maxCents = Math.max(0, Math.round(Number(q.max_amount) * 100) || 0);
    if (['yes', 'done', 'no'].includes(String(q.reimbursable))) {
      f.reimbursable = String(q.reimbursable);
    }
    f.sort = ['date_desc', 'date_asc', 'amount_desc', 'amount_asc'].includes(String(q.sort)) ? String(q.sort) : 'date_desc';
    f.page = Math.max(1, Number(q.page) || 1);
    f.pageSize = Math.min(200, Math.max(1, Number(q.limit) || 20));

    const result = txn.listTransactions(ledgerId, f);
    const imgMap = att.countByTxnIds(result.rows.map((r) => r.id));
    res.json({
      ok: true,
      total: result.total,
      page: result.page,
      page_size: result.pageSize,
      pages: result.pages,
      count: result.rows.length,
      sum: {
        income: result.sum.income,
        expense: result.sum.expense,
        net: result.sum.income - result.sum.expense,
      },
      transactions: result.rows.map((t) => publicTxn(t, { attachment_count: imgMap.get(Number(t.id)) || 0 })),
    });
  } catch (e) {
    handleError(res, e);
  }
});

/** 最近记账（含关联的账单截图），便于外部工具在聊天里回执「记好了 + 原图」 */
router.get('/transactions/recent', (req, res) => {
  const { ledgerId } = req.openAuth;
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 10));
  const rows = all(
    `SELECT t.id, t.type, t.amount_cents, t.currency, t.txn_date, t.merchant, t.note, t.source, t.created_at,
            c.name AS category_name, a.name AS account_name
     FROM transactions t
     LEFT JOIN categories c ON c.id = t.category_id
     LEFT JOIN accounts a ON a.id = t.account_id
     WHERE t.ledger_id = ? AND t.deleted_at IS NULL
     ORDER BY t.txn_date DESC, t.id DESC LIMIT ?`,
    ledgerId, limit
  );
  const imgMap = att.listByTxnIds(rows.map((r) => r.id));
  res.json({
    ok: true,
    count: rows.length,
    transactions: rows.map((r) => ({
      ...r,
      images: (imgMap.get(Number(r.id)) || []).map((i) => ({ id: i.id, path: `/uploads/${i.rel_path}`, size: i.size })),
    })),
  });
});

router.get('/transactions/:id', (req, res) => {
  const { ledgerId } = req.openAuth;
  const id = Number(req.params.id);
  const t = txn.getTransaction(id, ledgerId);
  if (!t) return fail(res, 404, 'NOT_FOUND', '记录不存在');
  const images = att.listByTxn(t.id).map((a) => ({
    id: a.id, path: `/uploads/${a.rel_path}`, size: a.size, mime: a.mime, created_at: a.created_at,
  }));
  res.json({ ok: true, transaction: publicTxn(t, { images }) });
});

router.patch('/transactions/:id', requireWrite, (req, res) => {
  const { ledgerId, userId } = req.openAuth;
  const id = Number(req.params.id);
  const old = get('SELECT * FROM transactions WHERE id = ? AND ledger_id = ? AND deleted_at IS NULL', id, ledgerId);
  if (!old) return fail(res, 404, 'NOT_FOUND', '记录不存在');
  const body = req.body || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  try {
    const createdAccounts = [];
    const autoCreate = body.create_accounts !== false && body.create_accounts !== 'false' && body.create_accounts !== 0;

    let type = old.type;
    if (has('type')) {
      const t = normType(body.type);
      if (!t) throw new ApiError(400, 'INVALID_TYPE', `未知交易类型：${body.type}`);
      type = t;
    }

    let amountCents = Number(old.amount_cents);
    if (has('amount') || has('amount_cents')) {
      amountCents = parseAmount(body);
      if (!amountCents) throw new ApiError(400, 'INVALID_AMOUNT', '金额无效（请传 amount，单位：元，正数）');
    }

    const currency = has('currency') ? String(body.currency || 'CNY').toUpperCase().slice(0, 8) : old.currency;
    let rate = Number(old.rate) || 1;
    if (has('rate') && Number(body.rate) > 0) rate = Number(body.rate);
    else if (has('currency') && currency !== old.currency) rate = rateFor(currency);

    let accountId = old.account_id || null;
    if (has('account_id')) accountId = resolveAccount(ledgerId, body.account_id, { autoCreate: false });
    else if (has('account') || has('account_name')) {
      const val = has('account') ? body.account : body.account_name;
      accountId = resolveAccount(ledgerId, val, { autoCreate, created: createdAccounts });
      if (!accountId && String(val || '').trim()) throw new ApiError(400, 'UNKNOWN_ACCOUNT', `未找到账户：${val}`);
    }

    let toAccountId = old.to_account_id || null;
    if (TRANSFER_TYPES.includes(type)) {
      if (has('to_account_id')) toAccountId = resolveAccount(ledgerId, body.to_account_id, { autoCreate: false });
      else if (has('to_account') || has('to_account_name')) {
        const val = has('to_account') ? body.to_account : body.to_account_name;
        toAccountId = resolveAccount(ledgerId, val, { autoCreate, created: createdAccounts });
      }
      if (!toAccountId) throw new ApiError(400, 'ACCOUNT_REQUIRED', '转账需要提供 to_account（转入账户）');
    } else {
      toAccountId = null;
    }
    if (ACCOUNT_REQUIRED_TYPES.includes(type) && !accountId) {
      throw new ApiError(400, 'ACCOUNT_REQUIRED', `该类型（${type}）需要提供 account（账户名）`);
    }

    let categoryId = old.category_id || null;
    if (has('category_id')) {
      if (body.category_id === null || body.category_id === '') categoryId = null;
      else {
        categoryId = validCategoryId(ledgerId, body.category_id);
        if (!categoryId) throw new ApiError(400, 'UNKNOWN_CATEGORY', `未找到分类 id：${body.category_id}`);
      }
    } else if (has('category')) {
      if (body.category === null || body.category === '') categoryId = null;
      else {
        const c = resolveCategory(ledgerId, body.category, fd.kindOf(type));
        if (!c) throw new ApiError(400, 'UNKNOWN_CATEGORY', `未找到分类：${body.category}`);
        categoryId = Number(c.id);
      }
    }

    let txnDate = old.txn_date;
    if (has('date') || has('txn_date')) {
      const d = dateStr(has('date') ? body.date : body.txn_date);
      if (!d) throw new ApiError(400, 'INVALID_DATE', '日期格式应为 YYYY-MM-DD');
      txnDate = d;
    }

    const note = has('note') ? body.note : old.note;
    const merchant = has('merchant') ? body.merchant : old.merchant;
    const status = has('status') ? (body.status === 'pending' ? 'pending' : 'cleared') : old.status;
    const isReimbursable = has('is_reimbursable') ? (body.is_reimbursable ? 1 : 0) : old.is_reimbursable;

    let tags;
    if (has('tags')) tags = Array.isArray(body.tags) ? body.tags.join(' ') : String(body.tags || '');
    else {
      tags = all(
        `SELECT tg.name FROM transaction_tags tt JOIN tags tg ON tg.id = tt.tag_id WHERE tt.transaction_id = ?`,
        id
      ).map((r) => r.name).join(' ');
    }

    txn.updateTransaction(id, ledgerId, userId, {
      type, amount_cents: amountCents, currency, rate,
      account_id: accountId, to_account_id: toAccountId, category_id: categoryId,
      txn_date: txnDate, note: note || '', merchant: merchant || '', status,
      is_reimbursable: isReimbursable, tags,
    });
    auth.audit(req, 'api.txn.update', {
      ledgerId, entity: 'transaction', entityId: id,
      detail: `开放API·${req.openAuth.tokenName} 修改记录 #${id}`,
    });
    res.json({
      ok: true,
      id,
      accounts_created: createdAccounts,
      transaction: publicTxn(txn.getTransaction(id, ledgerId)),
    });
  } catch (e) {
    handleError(res, e);
  }
});

router.delete('/transactions/:id', requireWrite, (req, res) => {
  const { ledgerId } = req.openAuth;
  const id = Number(req.params.id);
  const ok = txn.softDelete(id, ledgerId);
  if (!ok) return fail(res, 404, 'NOT_FOUND', '记录不存在');
  auth.audit(req, 'api.txn.delete', {
    ledgerId, entity: 'transaction', entityId: id,
    detail: `开放API·${req.openAuth.tokenName} 删除记录 #${id}`,
  });
  res.json({ ok: true, id, deleted: true });
});

router.post('/transactions/:id/reimburse', requireWrite, (req, res) => {
  const { ledgerId, userId } = req.openAuth;
  const id = Number(req.params.id);
  const body = req.body || {};
  try {
    const old = get('SELECT * FROM transactions WHERE id = ? AND ledger_id = ? AND deleted_at IS NULL', id, ledgerId);
    if (!old) return fail(res, 404, 'NOT_FOUND', '记录不存在');
    if (!old.is_reimbursable) return fail(res, 400, 'NOT_REIMBURSABLE', '该记录未标记为可报销');
    if (old.reimbursed_at) return fail(res, 409, 'ALREADY_REIMBURSED', '该记录已报销');
    let accountId = null;
    if (body.account_id !== undefined && body.account_id !== null) accountId = resolveAccount(ledgerId, body.account_id, { autoCreate: false });
    else if (body.account) accountId = resolveAccount(ledgerId, body.account, { autoCreate: body.create_accounts !== false, created: [] });
    const r = txn.markReimbursed([id], ledgerId, userId, accountId);
    auth.audit(req, 'api.txn.reimburse', {
      ledgerId, entity: 'transaction', entityId: r.txnId,
      detail: `开放API·${req.openAuth.tokenName} 报销记录 #${id} ¥${(r.total / 100).toFixed(2)}`,
    });
    res.json({ ok: true, id: r.txnId, reimbursement_txn_id: r.txnId, total_cents: r.total, total: (r.total / 100).toFixed(2), count: r.count });
  } catch (e) {
    handleError(res, e);
  }
});

/* ============================== AI 识别记账 ============================== */

const MAX_IMAGES = 6;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const DRAFT_TTL_MS = 30 * 60 * 1000;

function parseImagesInput(rawImages) {
  const images = [];
  for (const img of rawImages) {
    const url = String((img && (img.dataUrl || img.url)) || img || '');
    const m = /^data:([^;]+);base64,(.+)$/.exec(url);
    if (!m) throw new ApiError(400, 'INVALID_IMAGE', 'images 元素必须是 dataURL（data:image/...;base64,xxx）');
    if (Buffer.byteLength(m[2], 'base64') > MAX_IMAGE_BYTES) {
      throw new ApiError(400, 'IMAGE_TOO_LARGE', '单张图片请小于 8MB');
    }
    images.push({ dataUrl: url });
  }
  return images;
}

function saveImages(images, ledgerId, userId, warnings) {
  const saved = [];
  for (const img of images) {
    try {
      saved.push(att.saveDataUrlImage({ dataUrl: img.dataUrl, ledgerId, userId }));
    } catch (e) {
      warnings.push(`有图片保存失败（${e.message}），识别继续。`);
    }
  }
  return saved;
}

function firstAccountId(ledgerId) {
  return Number(get('SELECT id FROM accounts WHERE ledger_id = ? AND is_archived = 0 ORDER BY sort_order, id LIMIT 1', ledgerId)?.id) || null;
}

/**
 * 把识别出的条目写入账本（/ai/bill confirm 与 /ai/bill/confirm 共用）
 * 账户解析链：条目自带 → default_account（可自动创建）→ 账本第一个账户
 */
function insertAiItems(ledgerId, userId, items, defaultAccName, createdAccounts) {
  const created = [];
  const errors = [];
  for (const it of items) {
    try {
      const type = normType(it.type, 'expense') || 'expense';
      let accountId = Number(it.account_id) || 0;
      if (!accountId) accountId = resolveAccount(ledgerId, it.account_name || defaultAccName, { created: createdAccounts });
      if (!accountId) accountId = firstAccountId(ledgerId);

      let categoryId = Number(it.category_id) || 0;
      if (!categoryId && it.category_name) {
        const c = resolveCategory(ledgerId, it.category_name, fd.kindOf(type));
        if (c) categoryId = Number(c.id);
      }

      const currency = String(it.currency || 'CNY').toUpperCase().slice(0, 8);
      const rate = Number(it.rate) > 0 ? Number(it.rate) : rateFor(currency);

      const id = txn.createTransaction(ledgerId, userId, {
        type,
        amount_cents: Number(it.amount_cents) || 0,
        currency,
        rate,
        account_id: accountId,
        category_id: categoryId || null,
        txn_date: dateStr(it.txn_date) || todayStr(),
        note: it.note || '',
        merchant: it.merchant || '',
        tags: it.tags || '',
        is_reimbursable: it.is_reimbursable ? 1 : 0,
        source: 'api_open_ai',
        ai_json: JSON.stringify(it.raw || it).slice(0, 4000),
      });
      created.push(id);
    } catch (e) {
      errors.push(`${it.merchant || it.note || '一笔'}：${e.message}`);
    }
  }
  return { created, errors };
}

function describeImages(ledgerId, imageIds, createdIds) {
  if (!imageIds.length) return [];
  const linked = (createdIds && createdIds.length)
    ? att.linkImagesToTxns({ ledgerId, imageIds, txnIds: createdIds })
    : [];
  return imageIds.map((imgId) => {
    const row = att.getById(ledgerId, imgId);
    return {
      id: imgId,
      path: row ? `/uploads/${row.rel_path}` : null,
      size: row ? row.size : null,
      txn_id: (linked.find((l) => l.image_id === imgId) || {}).txn_id ?? (row ? (row.txn_id ?? null) : null),
    };
  });
}

/** 读取已上传附件并转成 dataURL（用于 ai/bill 的 attachment_ids） */
function loadAttachmentDataUrl(ledgerId, id) {
  const numId = Number(id) || 0;
  if (!numId) throw new ApiError(400, 'BAD_REQUEST', 'attachment_ids 含非法 id');
  const row = att.getById(ledgerId, numId);
  if (!row) throw new ApiError(404, 'ATTACHMENT_NOT_FOUND', `附件不存在：${numId}`);
  if (Number(row.size) > MAX_IMAGE_BYTES) throw new ApiError(400, 'IMAGE_TOO_LARGE', `附件 ${numId} 超过 8MB`);
  const found = att.resolveFile(ledgerId, numId);
  if (!found) throw new ApiError(404, 'ATTACHMENT_NOT_FOUND', `附件文件缺失：${numId}`);
  const buf = fs.readFileSync(found.abs);
  const mime = row.mime || 'image/png';
  return `data:${mime};base64,${buf.toString('base64')}`;
}

/** 读取原始请求体（用于 Content-Type: image/* 的二进制上传），超过上限抛 413 */
function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        reject(new ApiError(413, 'IMAGE_TOO_LARGE', '单张图片请小于 8MB'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!done) resolve(Buffer.concat(chunks)); });
    req.on('error', (e) => { if (!done) reject(e); });
  });
}

/** 有符号金额 → 分（负数表示取出/冲销）；空值返回 0 */
function centsFrom(v) {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) : 0;
  const n = Number(String(v).replace(/[^\d.\-]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/** 读取金额字段：优先 *_cents（整数分），回退元字段 */
function centsField(body, centsKey, yuanKey) {
  if (body[centsKey] !== undefined && body[centsKey] !== null && body[centsKey] !== '') {
    const n = Math.round(Number(body[centsKey]));
    return Number.isFinite(n) ? n : 0;
  }
  if (body[yuanKey] !== undefined) return centsFrom(body[yuanKey]);
  return undefined;
}

router.post('/ai/bill', async (req, res) => {
  const { ledgerId, userId } = req.openAuth;
  const body = req.body || {};
  if (!req.openAuth.canWrite) {
    return fail(res, 403, auth.canWrite(req.openAuth.role) ? 'TOKEN_READ_ONLY' : 'READ_ONLY',
      auth.canWrite(req.openAuth.role) ? '该令牌只有只读权限（scopes=read），请换成读写令牌' : '你在该账本中只有只读权限，不能写入');
  }
  try {
    const rawImages = Array.isArray(body.images) ? body.images.slice(0, MAX_IMAGES) : [];
    const attachmentIds = (Array.isArray(body.attachment_ids) ? body.attachment_ids : [])
      .map(Number).filter(Boolean).slice(0, MAX_IMAGES);
    const text = String(body.text || '').slice(0, 4000);
    if (!rawImages.length && !attachmentIds.length && !text) {
      return fail(res, 400, 'BAD_REQUEST', '请提供 images（dataURL 数组）、attachment_ids（已上传附件 id）或 text 账单文字');
    }
    const inlineImages = parseImagesInput(rawImages.slice(0, Math.max(0, MAX_IMAGES - attachmentIds.length)));
    const images = inlineImages.slice();
    for (const aid of attachmentIds) images.push({ dataUrl: loadAttachmentDataUrl(ledgerId, aid) });

    const confirm = body.confirm === true || body.confirm === 'true' || body.confirm === 1;
    // 图片留档：入库时必然保存并关联；草稿模式默认不留档（试探性调用不堆垃圾），传 save_images=true 可强制留档
    const wantSave = confirm || body.save_images === true || body.save_images === 'true' || body.save_images === 1;

    const result = await ai.analyzeBill({ images, text, ledgerId });
    const saveWarnings = [];
    // 识别出可入账条目后才把新图落盘，避免「识别不出却留下孤儿图片」
    const savedImages = (wantSave && result.items && result.items.length)
      ? saveImages(inlineImages, ledgerId, userId, saveWarnings)
      : [];
    const warnings = [...(result.warnings || []), ...saveWarnings];
    const defaultAccName = body.default_account || body.default_account_name;
    const draftImageIds = [...attachmentIds, ...savedImages.map((s) => s.id)];

    if (!confirm) {
      const draftToken = 'dr_' + crypto.randomBytes(12).toString('base64url');
      const createdAt = nowStr();
      const expiresAt = nowStr(new Date(Date.now() + DRAFT_TTL_MS));
      try {
        run(
          `INSERT INTO ai_drafts (token, ledger_id, user_id, payload, created_at, expires_at) VALUES (?,?,?,?,?,?)`,
          draftToken, ledgerId, userId,
          JSON.stringify({
            engine: result.engine, model: result.model || null, warnings,
            items: result.items, image_ids: draftImageIds,
          }),
          createdAt, expiresAt
        );
      } catch { /* 草稿落库失败不影响返回内容，只是不能按 token 确认 */ }
      return res.json({
        ok: true, engine: result.engine, model: result.model || null,
        warnings, drafts: result.items, confirmed: false,
        draft_token: draftToken, expires_at: expiresAt,
        images: describeImages(ledgerId, draftImageIds, []),
        hint: '检查 drafts 无误后，用 draft_token 调用 POST /api/open/ai/bill/confirm 直接入库（或 confirm=true 重新下发 /ai/bill）',
      });
    }

    const createdAccounts = [];
    const { created, errors } = insertAiItems(ledgerId, userId, result.items, defaultAccName, createdAccounts);
    const allImageIds = [...attachmentIds, ...savedImages.map((s) => s.id)];
    const imagesOut = describeImages(ledgerId, allImageIds, created);

    auth.audit(req, 'api.ai.bill', {
      ledgerId, detail: `开放API·${req.openAuth.tokenName} ${result.engine} 识别并入库 ${created.length} 笔，图片 ${allImageIds.length} 张`,
    });
    res.json({
      ok: created.length > 0,
      engine: result.engine, model: result.model || null,
      warnings, accounts_created: createdAccounts,
      confirmed: true, created: created.length, ids: created, errors,
      images: imagesOut,
    });
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/ai/bill/confirm', requireWrite, (req, res) => {
  const { ledgerId, userId } = req.openAuth;
  const body = req.body || {};
  const token = String(body.draft_token || '').trim();
  if (!token) return fail(res, 400, 'BAD_REQUEST', '请提供 draft_token（/ai/bill 草稿模式返回）');
  const row = get('SELECT * FROM ai_drafts WHERE token = ?', token);
  if (!row || Number(row.ledger_id) !== Number(ledgerId)) return fail(res, 404, 'DRAFT_NOT_FOUND', '草稿不存在或不属于当前账本');
  if (row.consumed_at) return fail(res, 409, 'DRAFT_CONSUMED', '该草稿已确认入库过');
  if (String(row.expires_at) < nowStr()) return fail(res, 410, 'DRAFT_EXPIRED', '草稿已过期（30 分钟有效），请重新识别');
  try {
    let payload = {};
    try { payload = JSON.parse(row.payload || '{}'); } catch { payload = {}; }
    const items = Array.isArray(body.items) ? body.items : (payload.items || []);
    if (!Array.isArray(items) || !items.length) return fail(res, 400, 'BAD_REQUEST', '草稿中没有可入库的条目');
    const createdAccounts = [];
    const defaultAccName = body.default_account || body.default_account_name;
    const { created, errors } = insertAiItems(ledgerId, userId, items, defaultAccName, createdAccounts);
    const imageIds = Array.isArray(payload.image_ids) ? payload.image_ids : [];
    const imagesOut = describeImages(ledgerId, imageIds, created);
    run('UPDATE ai_drafts SET consumed_at = ? WHERE token = ?', nowStr(), token);
    auth.audit(req, 'api.ai.bill.confirm', {
      ledgerId, detail: `开放API·${req.openAuth.tokenName} 确认草稿入库 ${created.length} 笔`,
    });
    res.json({
      ok: created.length > 0,
      engine: payload.engine || null, model: payload.model || null,
      warnings: payload.warnings || [],
      accounts_created: createdAccounts,
      confirmed: true, created: created.length, ids: created, errors, images: imagesOut,
    });
  } catch (e) {
    handleError(res, e);
  }
});

/* =============================== 统计 =============================== */

router.get('/summary', (req, res) => {
  const { ledgerId } = req.openAuth;
  const { from, to } = resolveRange(req.query || {}, { defaultMonth: true });
  if (!from || !to) return fail(res, 400, 'BAD_REQUEST', '请提供 month（YYYY-MM）或 from/to（YYYY-MM-DD）');
  const s = txn.summary(ledgerId, from, to);
  const days = Math.max(1, Math.round((new Date(`${to}T00:00:00`) - new Date(`${from}T00:00:00`)) / 86400000) + 1);
  res.json({
    ok: true, from, to,
    income_cents: s.income, expense_cents: s.expense, net_cents: s.net,
    income: (s.income / 100).toFixed(2), expense: (s.expense / 100).toFixed(2), net: (s.net / 100).toFixed(2),
    count: s.count, days,
    daily_avg_expense_cents: Math.round(s.expense / days),
  });
});

router.get('/stats/categories', (req, res) => {
  const { ledgerId } = req.openAuth;
  const q = req.query || {};
  const kind = q.kind === 'income' ? 'income' : 'expense';
  const { from, to } = resolveRange(q, { defaultMonth: true });
  if (!from || !to) return fail(res, 400, 'BAD_REQUEST', '请提供 month（YYYY-MM）或 from/to（YYYY-MM-DD）');
  const rows = txn.categoryBreakdown(ledgerId, from, to, kind);
  const total = rows.reduce((s, r) => s + Number(r.total || 0), 0);
  res.json({
    ok: true, from, to, kind,
    total_cents: total,
    categories: rows.map((r) => ({
      name: r.name, icon: r.icon, color: r.color,
      total_cents: Number(r.total), total: (Number(r.total) / 100).toFixed(2),
      count: Number(r.cnt),
      percent: total > 0 ? Math.round((Number(r.total) / total) * 1000) / 10 : 0,
    })),
  });
});

router.get('/stats/trend', (req, res) => {
  const { ledgerId } = req.openAuth;
  const months = Math.min(24, Math.max(1, Number(req.query.months) || 6));
  const rows = txn.monthlyTrend(ledgerId, months);
  res.json({
    ok: true, months,
    trend: rows.map((r) => ({
      month: r.month,
      income_cents: r.income, expense_cents: r.expense, net_cents: r.income - r.expense,
    })),
  });
});

router.get('/stats/members', (req, res) => {
  const { ledgerId } = req.openAuth;
  const { from, to } = resolveRange(req.query || {}, { defaultMonth: true });
  if (!from || !to) return fail(res, 400, 'BAD_REQUEST', '请提供 month（YYYY-MM）或 from/to（YYYY-MM-DD）');
  const rows = txn.memberBreakdown(ledgerId, from, to);
  res.json({ ok: true, from, to, members: rows });
});

/* =============================== 基础数据 =============================== */

router.get('/accounts', (req, res) => {
  const { ledgerId } = req.openAuth;
  const ov = txn.accountOverview(ledgerId);
  res.json({
    ok: true,
    assets_cents: ov.assets, liabilities_cents: ov.liabilities, net_worth_cents: ov.net,
    accounts: ov.accounts.map((a) => ({
      id: a.id, name: a.name, type: a.type,
      type_label: ACCOUNT_TYPE_MAP[a.type]?.label || a.type,
      icon: a.icon, currency: a.currency,
      balance_cents: Number(a.balance_cents), balance: (Number(a.balance_cents) / 100).toFixed(2),
      initial_cents: Number(a.initial_cents),
      include_in_net: !!a.include_in_net,
      credit_limit: a.credit_limit || null, bill_day: a.bill_day || null, due_day: a.due_day || null,
    })),
  });
});

router.get('/categories', (req, res) => {
  const { ledgerId } = req.openAuth;
  const kind = req.query.kind === 'income' || req.query.kind === 'expense' ? req.query.kind : null;
  const cats = fd.flatCategories(ledgerId, kind);
  res.json({
    ok: true, count: cats.length,
    categories: cats.map((c) => ({
      id: c.id, name: c.name, path: c.path, kind: c.kind,
      parent_id: c.parent_id || null, parent_name: c.parent_name || null,
      icon: c.icon || null, color: c.color || null,
      is_system: c.ledger_id === null || c.ledger_id === undefined,
    })),
  });
});

/* =============================== 规划数据 =============================== */

router.get('/budgets', (req, res) => {
  const { ledgerId } = req.openAuth;
  const rows = all(
    `SELECT b.*, c.name AS category_name, a.name AS account_name
     FROM budgets b LEFT JOIN categories c ON c.id = b.category_id LEFT JOIN accounts a ON a.id = b.account_id
     WHERE b.ledger_id = ? ORDER BY b.is_active DESC, b.id`,
    ledgerId
  );
  const items = rows.map((b) => {
    const range = sch.budgetPeriodRange(b, new Date());
    const used = sch.budgetUsedInRange(b, range.start, range.end);
    const amount = Number(b.amount_cents);
    return {
      id: b.id, name: b.name, scope: b.scope, period: b.period,
      category_id: b.category_id || null, category_name: b.category_name || null,
      account_id: b.account_id || null, account_name: b.account_name || null,
      amount_cents: amount, used_cents: used, remaining_cents: amount - used,
      percent: amount > 0 ? Math.round((used / amount) * 1000) / 10 : 0,
      is_active: !!b.is_active,
      range: { start: range.start, end: range.end, label: range.label },
    };
  });
  res.json({ ok: true, count: items.length, budgets: items });
});

router.get('/subscriptions', (req, res) => {
  const { ledgerId } = req.openAuth;
  const ov = subs.overview(ledgerId);
  const items = ov.items.map((s) => ({
    id: s.id, name: s.name, icon: s.icon, plan: s.plan || null,
    amount_cents: Number(s.amount_cents), currency: s.currency,
    cycle: s.cycle, cycle_n: s.cycle_n, cycle_label: s.cycleLabel,
    status: s.status, status_label: s.statusLabel,
    next_charge_at: s.next_charge_at, days_left: s.daysLeft, due_label: s.dueLabel,
    monthly_cents: s.monthly_cents, annual_cents: s.annual_cents,
    account_id: s.account_id || null, account_name: s.account_name || null,
    category_id: s.category_id || null, category_name: s.category_name || null,
    auto_renew: !!s.auto_renew, trial_ends_on: s.trial_ends_on || null, note: s.note || null,
  }));
  res.json({
    ok: true, count: items.length, subscriptions: items,
    monthly_total_cents: ov.monthlyTotal, annual_total_cents: ov.annualTotal,
    due_this_month: ov.dueThisMonth, this_month_charged_cents: ov.thisMonthCharged,
    upcoming: ov.upcoming ? { id: ov.upcoming.id, name: ov.upcoming.name, next_charge_at: ov.upcoming.next_charge_at, days_left: ov.upcoming.daysLeft } : null,
  });
});

router.get('/debts', (req, res) => {
  const { ledgerId } = req.openAuth;
  const rows = all(
    `SELECT d.*, a.name AS account_name FROM debts d LEFT JOIN accounts a ON a.id = d.account_id
     WHERE d.ledger_id = ? ORDER BY d.status DESC, COALESCE(d.due_date, '9999') LIMIT 300`,
    ledgerId
  );
  const open = rows.filter((d) => d.status === 'open');
  const receivable = open.filter((d) => d.direction === 'receivable').reduce((s, d) => s + Number(d.balance_cents), 0);
  const payable = open.filter((d) => d.direction === 'payable').reduce((s, d) => s + Number(d.balance_cents), 0);
  res.json({
    ok: true, count: rows.length, receivable_cents: receivable, payable_cents: payable,
    debts: rows.map((d) => ({
      id: d.id, direction: d.direction, counterparty: d.counterparty,
      principal_cents: Number(d.principal_cents), balance_cents: Number(d.balance_cents),
      currency: d.currency, status: d.status, due_date: d.due_date || null, note: d.note || null,
      account_id: d.account_id || null, account_name: d.account_name || null,
    })),
  });
});

router.get('/goals', (req, res) => {
  const { ledgerId } = req.openAuth;
  const today = todayStr();
  const rows = all(
    `SELECT g.*, a.name AS account_name FROM goals g LEFT JOIN accounts a ON a.id = g.account_id
     WHERE g.ledger_id = ? ORDER BY CASE g.status WHEN 'active' THEN 0 ELSE 1 END, g.id`,
    ledgerId
  );
  const goals = rows.map((g) => {
    const target = Number(g.target_cents);
    const saved = Number(g.saved_cents);
    let daysLeft = null;
    if (g.target_date) daysLeft = Math.round((new Date(`${g.target_date}T00:00:00`) - new Date(`${today}T00:00:00`)) / 86400000);
    return {
      id: g.id, name: g.name, icon: g.icon,
      target_cents: target, saved_cents: saved, remaining_cents: Math.max(0, target - saved),
      percent: target > 0 ? Math.min(100, Math.round((saved / target) * 1000) / 10) : 0,
      target_date: g.target_date || null, days_left: daysLeft, status: g.status,
      account_id: g.account_id || null, account_name: g.account_name || null, note: g.note || null,
    };
  });
  res.json({ ok: true, count: goals.length, goals });
});

router.get('/recurring', (req, res) => {
  const { ledgerId } = req.openAuth;
  const rows = all(
    `SELECT * FROM recurring_rules WHERE ledger_id = ? ORDER BY is_active DESC, next_run_at`,
    ledgerId
  );
  const items = rows.map((r) => {
    let payloadObj = [];
    try { payloadObj = JSON.parse(r.payload || '[]'); } catch { payloadObj = []; }
    const payload = Array.isArray(payloadObj) ? payloadObj : (payloadObj && Array.isArray(payloadObj.items) ? payloadObj.items : [payloadObj]);
    return {
      id: r.id, name: r.name, frequency: r.frequency, interval_n: r.interval_n,
      day_of_month: r.day_of_month || null, weekday: r.weekday === null || r.weekday === undefined ? null : r.weekday,
      next_run_at: r.next_run_at, last_run_at: r.last_run_at || null,
      auto_post: !!r.auto_post, is_active: !!r.is_active,
      items: payload.map((i) => ({
        type: i.type || 'expense',
        amount_cents: Number(i.amount_cents) || 0,
        account_id: i.account_id || null, category_id: i.category_id || null,
        note: i.note || '', merchant: i.merchant || '',
      })),
      total_cents: payload.reduce((s, i) => s + (Number(i.amount_cents) || 0), 0),
    };
  });
  res.json({ ok: true, count: items.length, recurring: items });
});

/* =============================== 成员 / 日统计 =============================== */

router.get('/members', (req, res) => {
  const { ledgerId } = req.openAuth;
  const rows = fd.members(ledgerId);
  res.json({
    ok: true,
    count: rows.length,
    members: rows.map((m) => ({
      user_id: m.user_id, username: m.username, display_name: m.display_name || m.username,
      role: m.role, nickname: m.nickname || null,
    })),
  });
});

router.get('/stats/daily', (req, res) => {
  const { ledgerId } = req.openAuth;
  const { from, to } = resolveRange(req.query || {}, { defaultMonth: true });
  if (!from || !to) return fail(res, 400, 'BAD_REQUEST', '请提供 month（YYYY-MM）或 from/to（YYYY-MM-DD）');
  const rows = txn.dailyBreakdown(ledgerId, from, to);
  res.json({
    ok: true, from, to,
    days: rows.map((d) => ({
      date: d.date, expense_cents: d.expense, income_cents: d.income,
      net_cents: d.income - d.expense, count: d.count,
    })),
  });
});

/* =============================== 基础数据写操作 =============================== */

function accountPublic(a) {
  if (!a) return null;
  return {
    id: Number(a.id), name: a.name, type: a.type,
    type_label: ACCOUNT_TYPE_MAP[a.type]?.label || a.type,
    icon: a.icon, currency: a.currency,
    initial_cents: Number(a.initial_cents), balance_cents: Number(a.balance_cents),
    credit_limit: a.credit_limit ?? null, bill_day: a.bill_day ?? null, due_day: a.due_day ?? null,
    institution: a.institution || null, note: a.note || null,
    include_in_net: !!a.include_in_net, is_archived: !!a.is_archived,
    sort_order: Number(a.sort_order) || 0,
  };
}

function categoryPublic(c) {
  if (!c) return null;
  return {
    id: c.id, name: c.name, path: c.path || c.name, kind: c.kind,
    parent_id: c.parent_id || null, parent_name: c.parent_name || null,
    icon: c.icon || null, color: c.color || null,
    is_system: c.ledger_id === null || c.ledger_id === undefined,
  };
}

router.post('/accounts', requireWrite, (req, res) => {
  const { ledgerId } = req.openAuth;
  const body = req.body || {};
  try {
    const name = String(body.name || '').trim().slice(0, 30);
    if (!name) return fail(res, 400, 'BAD_REQUEST', '请提供账户名称 name');
    if (body.type !== undefined && body.type !== null && String(body.type).trim() !== '' && !ACCOUNT_TYPE_MAP[body.type]) {
      return fail(res, 400, 'INVALID_ACCOUNT_TYPE', `未知账户类型：${body.type}（可用：${Object.keys(ACCOUNT_TYPE_MAP).join('/')}）`);
    }
    const type = ACCOUNT_TYPE_MAP[body.type] ? body.type : 'cash';
    if (get('SELECT id FROM accounts WHERE ledger_id = ? AND name = ? AND is_archived = 0', ledgerId, name)) {
      return fail(res, 409, 'ACCOUNT_EXISTS', `账户已存在：${name}`);
    }
    const initial = (body.initial_cents !== undefined && body.initial_cents !== null && body.initial_cents !== '')
      ? Math.round(Number(body.initial_cents) || 0)
      : centsFrom(body.initial_balance);
    const info = run(
      `INSERT INTO accounts (ledger_id, name, type, icon, currency, initial_cents, balance_cents, credit_limit,
        bill_day, due_day, institution, card_no, note, include_in_net, sort_order, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ledgerId, name, type, String(body.icon || ACCOUNT_TYPE_MAP[type].icon).slice(0, 8),
      String(body.currency || 'CNY').toUpperCase().slice(0, 8), initial, initial,
      (body.credit_limit !== undefined && body.credit_limit !== null && body.credit_limit !== '') ? centsFrom(body.credit_limit) : null,
      body.bill_day ? Number(body.bill_day) : null,
      body.due_day ? Number(body.due_day) : null,
      body.institution ? String(body.institution).slice(0, 40) : null,
      body.card_no ? String(body.card_no).slice(-4) : null,
      body.note ? String(body.note).slice(0, 200) : null,
      body.include_in_net === undefined ? 1 : (body.include_in_net ? 1 : 0),
      Number(body.sort_order) || 50, nowStr()
    );
    const id = Number(info.lastInsertRowid);
    auth.audit(req, 'api.account.create', { ledgerId, entity: 'account', entityId: id, detail: `开放API·${req.openAuth.tokenName} 创建账户「${name}」` });
    res.json({ ok: true, id, account: accountPublic(get('SELECT * FROM accounts WHERE id = ?', id)) });
  } catch (e) {
    handleError(res, e);
  }
});

router.patch('/accounts/:id', requireWrite, (req, res) => {
  const { ledgerId } = req.openAuth;
  const id = Number(req.params.id);
  const old = get('SELECT * FROM accounts WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!old) return fail(res, 404, 'NOT_FOUND', '账户不存在');
  const body = req.body || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  try {
    if (has('type') && !ACCOUNT_TYPE_MAP[body.type]) return fail(res, 400, 'INVALID_ACCOUNT_TYPE', `未知账户类型：${body.type}`);
    const name = has('name') ? String(body.name || '').trim().slice(0, 30) : old.name;
    if (!name) return fail(res, 400, 'BAD_REQUEST', '账户名称不能为空');
    if (name !== old.name && get('SELECT id FROM accounts WHERE ledger_id = ? AND name = ? AND id <> ? AND is_archived = 0', ledgerId, name, id)) {
      return fail(res, 409, 'ACCOUNT_EXISTS', `账户已存在：${name}`);
    }
    let initial = Number(old.initial_cents);
    if (has('initial_cents')) initial = Math.round(Number(body.initial_cents) || 0);
    else if (has('initial_balance')) initial = centsFrom(body.initial_balance);

    const next = {
      name,
      type: ACCOUNT_TYPE_MAP[body.type] ? body.type : old.type,
      icon: has('icon') ? String(body.icon || old.icon).slice(0, 8) : old.icon,
      currency: has('currency') ? String(body.currency || old.currency).toUpperCase().slice(0, 8) : old.currency,
      initial_cents: initial,
      credit_limit: has('credit_limit') ? ((body.credit_limit === null || body.credit_limit === '') ? null : centsFrom(body.credit_limit)) : old.credit_limit,
      bill_day: has('bill_day') ? (body.bill_day ? Number(body.bill_day) : null) : old.bill_day,
      due_day: has('due_day') ? (body.due_day ? Number(body.due_day) : null) : old.due_day,
      institution: has('institution') ? (body.institution ? String(body.institution).slice(0, 40) : null) : old.institution,
      note: has('note') ? (body.note ? String(body.note).slice(0, 200) : null) : old.note,
      include_in_net: has('include_in_net') ? (body.include_in_net ? 1 : 0) : old.include_in_net,
      is_archived: has('is_archived') ? (body.is_archived ? 1 : 0) : old.is_archived,
      sort_order: has('sort_order') ? (Number(body.sort_order) || old.sort_order) : old.sort_order,
    };
    run(
      `UPDATE accounts SET name=?, type=?, icon=?, currency=?, initial_cents=?, credit_limit=?, bill_day=?, due_day=?,
        institution=?, note=?, include_in_net=?, is_archived=?, sort_order=? WHERE id=? AND ledger_id=?`,
      next.name, next.type, next.icon, next.currency, next.initial_cents, next.credit_limit, next.bill_day, next.due_day,
      next.institution, next.note, next.include_in_net, next.is_archived, next.sort_order, id, ledgerId
    );
    recalcBalances(ledgerId);
    auth.audit(req, 'api.account.update', { ledgerId, entity: 'account', entityId: id, detail: `开放API·${req.openAuth.tokenName} 修改账户 #${id}` });
    res.json({ ok: true, id, account: accountPublic(get('SELECT * FROM accounts WHERE id = ?', id)) });
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/categories', requireWrite, (req, res) => {
  const { ledgerId } = req.openAuth;
  const body = req.body || {};
  try {
    const name = String(body.name || '').trim().slice(0, 20);
    if (!name) return fail(res, 400, 'BAD_REQUEST', '请提供分类名称 name');
    let kind = ['expense', 'income'].includes(body.kind) ? body.kind : null;
    if (body.kind !== undefined && body.kind !== null && String(body.kind).trim() !== '' && !kind) {
      return fail(res, 400, 'BAD_REQUEST', 'kind 只能是 expense 或 income');
    }
    let parent = null;
    if (body.parent_id !== undefined && body.parent_id !== null && body.parent_id !== '') {
      parent = get('SELECT * FROM categories WHERE id = ? AND (ledger_id IS NULL OR ledger_id = ?)', Number(body.parent_id), ledgerId);
      if (!parent) return fail(res, 404, 'UNKNOWN_PARENT', `父分类不存在：${body.parent_id}`);
    } else if (body.parent !== undefined && body.parent !== null && String(body.parent).trim() !== '') {
      parent = resolveCategory(ledgerId, body.parent, kind || undefined);
      if (!parent) return fail(res, 404, 'UNKNOWN_PARENT', `父分类不存在：${body.parent}`);
    }
    if (parent) {
      if (!kind) kind = parent.kind;
      if (parent.kind !== kind) return fail(res, 400, 'BAD_REQUEST', '子分类与父分类的收支类型不一致');
      if (parent.parent_id) parent = get('SELECT * FROM categories WHERE id = ?', parent.parent_id) || parent;
    }
    if (!kind) kind = 'expense';
    const dup = get(
      `SELECT id FROM categories WHERE ledger_id = ? AND name = ? AND kind = ? AND COALESCE(parent_id, 0) = ?`,
      ledgerId, name, kind, parent ? Number(parent.id) : 0
    );
    if (dup) return fail(res, 409, 'CATEGORY_EXISTS', `分类已存在：${name}`);
    const color = String(body.color || (parent && parent.color) || '#8c8c8c').slice(0, 16);
    const info = run(
      'INSERT INTO categories (ledger_id, name, kind, parent_id, icon, color, is_system, sort_order) VALUES (?,?,?,?,?,?,0,?)',
      ledgerId, name, kind, parent ? Number(parent.id) : null, String(body.icon || '🏷️').slice(0, 8), color, 999
    );
    const id = Number(info.lastInsertRowid);
    auth.audit(req, 'api.category.create', { ledgerId, entity: 'category', entityId: id, detail: `开放API·${req.openAuth.tokenName} 创建分类「${name}」` });
    const created = fd.flatCategories(ledgerId).find((c) => Number(c.id) === id);
    res.json({ ok: true, id, category: categoryPublic(created) });
  } catch (e) {
    handleError(res, e);
  }
});

router.patch('/categories/:id', requireWrite, (req, res) => {
  const { ledgerId } = req.openAuth;
  const id = Number(req.params.id);
  const c = get('SELECT * FROM categories WHERE id = ?', id);
  if (!c || (c.ledger_id !== null && Number(c.ledger_id) !== ledgerId)) {
    return fail(res, 404, 'NOT_FOUND', '分类不存在（系统内置分类不可修改）');
  }
  const body = req.body || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  try {
    const name = has('name') ? String(body.name || '').trim().slice(0, 20) : c.name;
    if (!name) return fail(res, 400, 'BAD_REQUEST', '分类名称不能为空');
    run(
      'UPDATE categories SET name=?, icon=?, color=? WHERE id = ?',
      name,
      has('icon') ? (String(body.icon || c.icon || '🏷️').slice(0, 8)) : c.icon,
      has('color') ? (String(body.color || c.color || '#8c8c8c').slice(0, 16)) : c.color,
      id
    );
    const updated = fd.flatCategories(ledgerId).find((x) => Number(x.id) === id);
    res.json({ ok: true, id, category: categoryPublic(updated) });
  } catch (e) {
    handleError(res, e);
  }
});

/* =============================== 规划写操作 =============================== */

function fetchBudgetRow(ledgerId, id) {
  return get(
    `SELECT b.*, c.name AS category_name, a.name AS account_name FROM budgets b
     LEFT JOIN categories c ON c.id = b.category_id LEFT JOIN accounts a ON a.id = b.account_id
     WHERE b.id = ? AND b.ledger_id = ?`,
    id, ledgerId
  );
}

function budgetView(b) {
  const range = sch.budgetPeriodRange(b, new Date());
  const used = sch.budgetUsedInRange(b, range.start, range.end);
  const amount = Number(b.amount_cents);
  return {
    id: b.id, name: b.name, scope: b.scope, period: b.period,
    category_id: b.category_id || null, category_name: b.category_name || null,
    account_id: b.account_id || null, account_name: b.account_name || null,
    amount_cents: amount, used_cents: used, remaining_cents: amount - used,
    percent: amount > 0 ? Math.round((used / amount) * 1000) / 10 : 0,
    is_active: !!b.is_active,
    range: { start: range.start, end: range.end, label: range.label },
  };
}

function resolveScopeTarget(ledgerId, scope, body, old) {
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  let categoryId = null;
  let accountId = null;
  if (scope === 'category') {
    if (has('category_id')) {
      if (body.category_id !== null && body.category_id !== '') {
        categoryId = validCategoryId(ledgerId, body.category_id);
        if (!categoryId) throw new ApiError(400, 'UNKNOWN_CATEGORY', `未找到分类 id：${body.category_id}`);
      }
    } else if (has('category')) {
      if (body.category !== null && body.category !== '') {
        const c = resolveCategory(ledgerId, body.category);
        if (!c) throw new ApiError(400, 'UNKNOWN_CATEGORY', `未找到分类：${body.category}`);
        categoryId = Number(c.id);
      }
    } else if (old && old.scope === 'category') categoryId = old.category_id || null;
    if (!categoryId) throw new ApiError(400, 'BAD_REQUEST', '分类预算需要提供 category 或 category_id');
  }
  if (scope === 'account') {
    if (has('account_id')) {
      if (body.account_id !== null && body.account_id !== '') {
        accountId = resolveAccount(ledgerId, body.account_id, { autoCreate: false });
        if (!accountId) throw new ApiError(400, 'UNKNOWN_ACCOUNT', `未找到账户 id：${body.account_id}`);
      }
    } else if (has('account')) {
      if (body.account !== null && body.account !== '') {
        accountId = resolveAccount(ledgerId, body.account, { autoCreate: false });
        if (!accountId) throw new ApiError(400, 'UNKNOWN_ACCOUNT', `未找到账户：${body.account}`);
      }
    } else if (old && old.scope === 'account') accountId = old.account_id || null;
    if (!accountId) throw new ApiError(400, 'BAD_REQUEST', '账户预算需要提供 account 或 account_id');
  }
  return { categoryId, accountId };
}

router.post('/budgets', requireWrite, (req, res) => {
  const { ledgerId } = req.openAuth;
  const body = req.body || {};
  try {
    const name = String(body.name || '').trim().slice(0, 30);
    if (!name) return fail(res, 400, 'BAD_REQUEST', '请提供预算名称 name');
    const amountCents = centsField(body, 'amount_cents', 'amount');
    if (!amountCents || amountCents <= 0) return fail(res, 400, 'INVALID_AMOUNT', '请提供预算金额 amount（元，正数）');
    const scope = ['overall', 'category', 'account'].includes(body.scope) ? body.scope : 'overall';
    const { categoryId, accountId } = resolveScopeTarget(ledgerId, scope, body, null);
    const period = ['monthly', 'yearly', 'weekly', 'custom'].includes(body.period) ? body.period : 'monthly';
    const info = run(
      `INSERT INTO budgets (ledger_id, name, scope, category_id, account_id, period, amount_cents, currency,
        trigger_type, rollover, alert_pct, start_date, end_date, is_active, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ledgerId, name, scope, categoryId, accountId, period, amountCents,
      String(body.currency || 'CNY').toUpperCase().slice(0, 8),
      body.trigger_type === 'income' ? 'income' : 'expense',
      body.rollover ? 1 : 0,
      Math.max(1, Math.min(200, Number(body.alert_pct) || 80)),
      dateStr(body.start_date) || null, dateStr(body.end_date) || null,
      body.is_active === false ? 0 : 1, nowStr()
    );
    const id = Number(info.lastInsertRowid);
    auth.audit(req, 'api.budget.create', { ledgerId, entity: 'budget', entityId: id, detail: `开放API·${req.openAuth.tokenName} 创建预算「${name}」` });
    res.json({ ok: true, id, budget: budgetView(fetchBudgetRow(ledgerId, id)) });
  } catch (e) {
    handleError(res, e);
  }
});

router.patch('/budgets/:id', requireWrite, (req, res) => {
  const { ledgerId } = req.openAuth;
  const id = Number(req.params.id);
  const old = fetchBudgetRow(ledgerId, id);
  if (!old) return fail(res, 404, 'NOT_FOUND', '预算不存在');
  const body = req.body || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  try {
    const next = {
      name: has('name') ? (String(body.name || '').trim().slice(0, 30) || old.name) : old.name,
      scope: ['overall', 'category', 'account'].includes(body.scope) ? body.scope : old.scope,
      period: ['monthly', 'yearly', 'weekly', 'custom'].includes(body.period) ? body.period : old.period,
      trigger_type: has('trigger_type') ? (body.trigger_type === 'income' ? 'income' : 'expense') : old.trigger_type,
      rollover: has('rollover') ? (body.rollover ? 1 : 0) : old.rollover,
      alert_pct: has('alert_pct') ? Math.max(1, Math.min(200, Number(body.alert_pct) || old.alert_pct)) : old.alert_pct,
      start_date: has('start_date') ? (dateStr(body.start_date) || null) : old.start_date,
      end_date: has('end_date') ? (dateStr(body.end_date) || null) : old.end_date,
      is_active: has('is_active') ? (body.is_active ? 1 : 0) : old.is_active,
    };
    if (has('amount_cents') || has('amount')) {
      const c = centsField(body, 'amount_cents', 'amount');
      if (!c || c <= 0) return fail(res, 400, 'INVALID_AMOUNT', '预算金额必须大于 0');
      next.amount_cents = c;
    } else next.amount_cents = Number(old.amount_cents);
    const { categoryId, accountId } = resolveScopeTarget(ledgerId, next.scope, body, old);
    run(
      `UPDATE budgets SET name=?, scope=?, category_id=?, account_id=?, period=?, amount_cents=?, trigger_type=?,
        rollover=?, alert_pct=?, start_date=?, end_date=?, is_active=? WHERE id=? AND ledger_id=?`,
      next.name, next.scope, categoryId, accountId, next.period, next.amount_cents, next.trigger_type,
      next.rollover, next.alert_pct, next.start_date, next.end_date, next.is_active, id, ledgerId
    );
    auth.audit(req, 'api.budget.update', { ledgerId, entity: 'budget', entityId: id, detail: `开放API·${req.openAuth.tokenName} 修改预算 #${id}` });
    res.json({ ok: true, id, budget: budgetView(fetchBudgetRow(ledgerId, id)) });
  } catch (e) {
    handleError(res, e);
  }
});

/* ------------------------------- 储蓄目标 ------------------------------- */

function fetchGoalRow(ledgerId, id) {
  return get(
    `SELECT g.*, a.name AS account_name FROM goals g LEFT JOIN accounts a ON a.id = g.account_id
     WHERE g.id = ? AND g.ledger_id = ?`,
    id, ledgerId
  );
}

function goalView(g, today = todayStr()) {
  if (!g) return null;
  const target = Number(g.target_cents);
  const saved = Number(g.saved_cents);
  let daysLeft = null;
  if (g.target_date) daysLeft = Math.round((new Date(`${g.target_date}T00:00:00`) - new Date(`${today}T00:00:00`)) / 86400000);
  return {
    id: g.id, name: g.name, icon: g.icon,
    target_cents: target, saved_cents: saved, remaining_cents: Math.max(0, target - saved),
    percent: target > 0 ? Math.min(100, Math.round((saved / target) * 1000) / 10) : 0,
    target_date: g.target_date || null, days_left: daysLeft, status: g.status,
    account_id: g.account_id || null, account_name: g.account_name || null, note: g.note || null,
  };
}

router.post('/goals', requireWrite, (req, res) => {
  const { ledgerId } = req.openAuth;
  const body = req.body || {};
  try {
    const name = String(body.name || '').trim().slice(0, 30);
    if (!name) return fail(res, 400, 'BAD_REQUEST', '请提供储蓄目标名称 name');
    let target;
    if (body.target_cents !== undefined && body.target_cents !== null && body.target_cents !== '') target = Math.round(Number(body.target_cents) || 0);
    else if (body.target !== undefined) target = centsFrom(body.target);
    else target = centsFrom(body.target_amount);
    if (!target || target <= 0) return fail(res, 400, 'INVALID_AMOUNT', '请提供目标金额 target（元，正数）');
    let saved = 0;
    if (body.saved_cents !== undefined) saved = Math.round(Number(body.saved_cents) || 0);
    else if (body.saved !== undefined) saved = centsFrom(body.saved);
    else if (body.saved_amount !== undefined) saved = centsFrom(body.saved_amount);
    let accountId = null;
    if (body.account_id !== undefined && body.account_id !== null && body.account_id !== '') {
      accountId = resolveAccount(ledgerId, body.account_id, { autoCreate: false });
      if (!accountId) return fail(res, 400, 'UNKNOWN_ACCOUNT', `未找到账户：${body.account_id}`);
    } else if (body.account) {
      accountId = resolveAccount(ledgerId, body.account, { autoCreate: false });
      if (!accountId) return fail(res, 400, 'UNKNOWN_ACCOUNT', `未找到账户：${body.account}`);
    }
    const status = saved >= target ? 'done' : 'active';
    const info = run(
      `INSERT INTO goals (ledger_id, name, icon, target_cents, saved_cents, account_id, target_date, status, note, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ledgerId, name, String(body.icon || '🎯').slice(0, 8), target, Math.max(0, saved), accountId,
      dateStr(body.target_date) || null, status,
      body.note ? String(body.note).slice(0, 200) : null, nowStr()
    );
    const id = Number(info.lastInsertRowid);
    auth.audit(req, 'api.goal.create', { ledgerId, entity: 'goal', entityId: id, detail: `开放API·${req.openAuth.tokenName} 创建目标「${name}」` });
    res.json({ ok: true, id, goal: goalView(fetchGoalRow(ledgerId, id)) });
  } catch (e) {
    handleError(res, e);
  }
});

router.patch('/goals/:id', requireWrite, (req, res) => {
  const { ledgerId } = req.openAuth;
  const id = Number(req.params.id);
  const old = fetchGoalRow(ledgerId, id);
  if (!old) return fail(res, 404, 'NOT_FOUND', '储蓄目标不存在');
  const body = req.body || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  try {
    const name = has('name') ? (String(body.name || '').trim().slice(0, 30) || old.name) : old.name;
    let target = Number(old.target_cents);
    if (has('target_cents')) target = Math.round(Number(body.target_cents) || 0);
    else if (has('target')) target = centsFrom(body.target);
    else if (has('target_amount')) target = centsFrom(body.target_amount);
    if (!target || target <= 0) return fail(res, 400, 'INVALID_AMOUNT', '目标金额必须大于 0');
    let accountId = old.account_id || null;
    if (has('account_id')) accountId = resolveAccount(ledgerId, body.account_id, { autoCreate: false });
    else if (has('account')) {
      accountId = resolveAccount(ledgerId, body.account, { autoCreate: false });
      if (body.account && !accountId) return fail(res, 400, 'UNKNOWN_ACCOUNT', `未找到账户：${body.account}`);
    }
    const status = has('status') ? (body.status === 'done' || body.status === 'active' ? body.status : old.status) : old.status;
    run(
      `UPDATE goals SET name=?, icon=?, target_cents=?, account_id=?, target_date=?, status=?, note=? WHERE id=? AND ledger_id=?`,
      name,
      has('icon') ? String(body.icon || old.icon).slice(0, 8) : old.icon,
      target, accountId,
      has('target_date') ? (dateStr(body.target_date) || null) : old.target_date,
      status,
      has('note') ? (body.note ? String(body.note).slice(0, 200) : null) : old.note,
      id, ledgerId
    );
    res.json({ ok: true, id, goal: goalView(fetchGoalRow(ledgerId, id)) });
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/goals/:id/deposit', requireWrite, (req, res) => {
  const { ledgerId, userId } = req.openAuth;
  const id = Number(req.params.id);
  const g = fetchGoalRow(ledgerId, id);
  if (!g) return fail(res, 404, 'NOT_FOUND', '储蓄目标不存在');
  const body = req.body || {};
  try {
    let delta;
    if (body.amount_cents !== undefined && body.amount_cents !== null && body.amount_cents !== '') delta = Math.round(Number(body.amount_cents) || 0);
    else if (body.amount !== undefined) delta = centsFrom(body.amount);
    else if (body.delta !== undefined) delta = centsFrom(body.delta);
    else delta = 0;
    if (!delta) return fail(res, 400, 'INVALID_AMOUNT', '请提供金额 amount（元，正数存入，负数取出）');
    let accountId = g.account_id || null;
    let txnId = null;
    if (body.create_txn) {
      if (body.account_id !== undefined && body.account_id !== null && body.account_id !== '') accountId = resolveAccount(ledgerId, body.account_id, { autoCreate: false });
      else if (body.account) accountId = resolveAccount(ledgerId, body.account, { autoCreate: false });
      if (!accountId) return fail(res, 400, 'ACCOUNT_REQUIRED', '生成流水需要提供账户 account（或先给目标绑定账户）');
    }
    const saved = Math.max(0, Number(g.saved_cents) + delta);
    const status = saved >= Number(g.target_cents) ? 'done' : 'active';
    run('UPDATE goals SET saved_cents = ?, status = ? WHERE id = ? AND ledger_id = ?', saved, status, id, ledgerId);
    if (body.create_txn) {
      txnId = txn.createTransaction(ledgerId, userId, {
        type: delta > 0 ? 'expense' : 'income',
        amount_cents: Math.abs(delta),
        account_id: accountId,
        txn_date: dateStr(body.date) || todayStr(),
        note: `储蓄目标「${g.name}」${delta > 0 ? '存入' : '取出'}`,
        source: 'api_open',
      });
    }
    res.json({ ok: true, id, goal: goalView(fetchGoalRow(ledgerId, id)), transaction_id: txnId });
  } catch (e) {
    handleError(res, e);
  }
});

/* ------------------------------- 订阅扣费 ------------------------------- */

function subscriptionFields(ledgerId, body, old, userId) {
  const b = body || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
  const name = has('name') ? String(b.name || '').trim().slice(0, 40) : (old ? old.name : '');
  if (!name) throw new ApiError(400, 'BAD_REQUEST', '请提供订阅名称 name');
  let amountCents;
  if (has('amount_cents')) amountCents = Math.abs(Math.round(Number(b.amount_cents) || 0));
  else if (has('amount')) amountCents = Math.abs(centsFrom(b.amount));
  else amountCents = old ? Math.abs(Number(old.amount_cents)) : 0;
  if (!amountCents) throw new ApiError(400, 'INVALID_AMOUNT', '请提供每期金额 amount（元，正数）');
  const cycle = has('cycle') ? subs.cycleOf(b.cycle) : (old ? old.cycle : 'monthly');
  const cycleN = has('cycle_n') ? Math.max(1, Math.min(12, Number(b.cycle_n) || 1)) : (old ? (Number(old.cycle_n) || 1) : 1);
  const anchorDay = has('anchor_day')
    ? Math.max(1, Math.min(31, Number(b.anchor_day) || 1))
    : (old && old.anchor_day ? Number(old.anchor_day) : Number(todayStr().slice(8, 10)));
  const anchorMonth = has('anchor_month')
    ? (b.anchor_month ? Math.max(1, Math.min(12, Number(b.anchor_month))) : null)
    : (old ? old.anchor_month : null);
  const trialEnds = has('trial_ends_on') ? (dateStr(b.trial_ends_on) || null) : (old ? old.trial_ends_on : null);
  const status = has('status')
    ? (['trial', 'active', 'paused'].includes(b.status) ? b.status : 'active')
    : (old ? old.status : 'active');
  let next = (has('next_charge_at') && dateStr(b.next_charge_at)) ? dateStr(b.next_charge_at) : (old ? old.next_charge_at : '');
  if (!next && trialEnds) next = trialEnds;
  if (!next) next = todayStr();
  let guard = 0;
  while (next < todayStr() && guard++ < 500) next = subs.advance(next, { cycle, cycle_n: cycleN, anchor_day: anchorDay });

  let accountId = old ? (old.account_id || null) : null;
  if (has('account_id')) {
    if (b.account_id === null || b.account_id === '') accountId = null;
    else {
      accountId = resolveAccount(ledgerId, b.account_id, { autoCreate: false });
      if (!accountId) throw new ApiError(400, 'UNKNOWN_ACCOUNT', `未找到账户 id：${b.account_id}`);
    }
  } else if (has('account')) {
    accountId = resolveAccount(ledgerId, b.account, { autoCreate: false });
    if (b.account && !accountId) throw new ApiError(400, 'UNKNOWN_ACCOUNT', `未找到账户：${b.account}`);
  }
  let categoryId = old ? (old.category_id || null) : null;
  if (has('category_id')) {
    if (b.category_id === null || b.category_id === '') categoryId = null;
    else {
      categoryId = validCategoryId(ledgerId, b.category_id);
      if (!categoryId) throw new ApiError(400, 'UNKNOWN_CATEGORY', `未找到分类 id：${b.category_id}`);
    }
  } else if (has('category')) {
    if (b.category === null || b.category === '') categoryId = null;
    else {
      const c = resolveCategory(ledgerId, b.category);
      if (!c) throw new ApiError(400, 'UNKNOWN_CATEGORY', `未找到分类：${b.category}`);
      categoryId = Number(c.id);
    }
  }
  return {
    name,
    icon: has('icon') ? ((String(b.icon || '🧾').slice(0, 8)) || '🧾') : (old ? old.icon : '🧾'),
    plan: has('plan') ? (b.plan ? String(b.plan).slice(0, 40) : null) : (old ? old.plan : null),
    vendor_url: has('vendor_url') ? (b.vendor_url ? String(b.vendor_url).slice(0, 200) : null) : (old ? old.vendor_url : null),
    amount_cents: amountCents,
    currency: has('currency') ? String(b.currency || 'CNY').toUpperCase().slice(0, 8) : (old ? old.currency : 'CNY'),
    cycle, cycle_n: cycleN, anchor_month: anchorMonth, anchor_day: anchorDay,
    account_id: accountId, category_id: categoryId,
    auto_renew: has('auto_renew') ? (b.auto_renew ? 1 : 0) : (old ? Number(old.auto_renew) : 1),
    trial_ends_on: trialEnds, next_charge_at: next,
    reminder_days: has('reminder_days') ? Math.max(0, Math.min(60, Number(b.reminder_days) || 0)) : (old ? Number(old.reminder_days) : 3),
    status,
    note: has('note') ? (b.note ? String(b.note).slice(0, 200) : null) : (old ? old.note : null),
    created_by_user_id: old ? old.created_by_user_id : userId,
  };
}

function fetchSubscriptionRow(ledgerId, id) {
  return get(
    `SELECT s.*, a.name AS account_name, c.name AS category_name, c.icon AS category_icon
     FROM subscriptions s LEFT JOIN accounts a ON a.id = s.account_id LEFT JOIN categories c ON c.id = s.category_id
     WHERE s.id = ? AND s.ledger_id = ?`,
    id, ledgerId
  );
}

function subscriptionPublic(row) {
  if (!row) return null;
  const d = subs.decorate(row, { charge_count: Number(row.charge_count) || 0 });
  return {
    id: d.id, name: d.name, icon: d.icon, plan: d.plan || null,
    amount_cents: Number(d.amount_cents), currency: d.currency,
    cycle: d.cycle, cycle_n: d.cycle_n, cycle_label: d.cycleLabel,
    status: d.status, status_label: d.statusLabel,
    next_charge_at: d.next_charge_at, days_left: d.daysLeft, due_label: d.dueLabel,
    monthly_cents: d.monthly_cents, annual_cents: d.annual_cents,
    account_id: d.account_id || null, account_name: d.account_name || null,
    category_id: d.category_id || null, category_name: d.category_name || null,
    auto_renew: !!d.auto_renew, trial_ends_on: d.trial_ends_on || null,
    reminder_days: Number(d.reminder_days) || 0, note: d.note || null,
  };
}

router.post('/subscriptions', requireWrite, (req, res) => {
  const { ledgerId, userId } = req.openAuth;
  try {
    const f = subscriptionFields(ledgerId, req.body || {}, null, userId);
    const info = run(
      `INSERT INTO subscriptions (ledger_id, name, icon, plan, vendor_url, amount_cents, currency, cycle, cycle_n,
        anchor_month, anchor_day, account_id, category_id, auto_renew, trial_ends_on, next_charge_at,
        reminder_days, status, note, created_by_user_id, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ledgerId, f.name, f.icon, f.plan, f.vendor_url, f.amount_cents, f.currency, f.cycle, f.cycle_n,
      f.anchor_month, f.anchor_day, f.account_id, f.category_id, f.auto_renew, f.trial_ends_on, f.next_charge_at,
      f.reminder_days, f.status, f.note, f.created_by_user_id, nowStr()
    );
    const id = Number(info.lastInsertRowid);
    auth.audit(req, 'api.subscription.create', { ledgerId, entity: 'subscription', entityId: id, detail: `开放API·${req.openAuth.tokenName} 创建订阅「${f.name}」` });
    res.json({ ok: true, id, subscription: subscriptionPublic(fetchSubscriptionRow(ledgerId, id)) });
  } catch (e) {
    handleError(res, e);
  }
});

router.patch('/subscriptions/:id', requireWrite, (req, res) => {
  const { ledgerId, userId } = req.openAuth;
  const id = Number(req.params.id);
  const old = fetchSubscriptionRow(ledgerId, id);
  if (!old) return fail(res, 404, 'NOT_FOUND', '订阅不存在');
  try {
    const f = subscriptionFields(ledgerId, req.body || {}, old, userId);
    run(
      `UPDATE subscriptions SET name=?, icon=?, plan=?, vendor_url=?, amount_cents=?, currency=?, cycle=?, cycle_n=?,
        anchor_month=?, anchor_day=?, account_id=?, category_id=?, auto_renew=?, trial_ends_on=?, next_charge_at=?,
        reminder_days=?, status=?, note=? WHERE id=? AND ledger_id=?`,
      f.name, f.icon, f.plan, f.vendor_url, f.amount_cents, f.currency, f.cycle, f.cycle_n,
      f.anchor_month, f.anchor_day, f.account_id, f.category_id, f.auto_renew, f.trial_ends_on, f.next_charge_at,
      f.reminder_days, f.status, f.note, id, ledgerId
    );
    auth.audit(req, 'api.subscription.update', { ledgerId, entity: 'subscription', entityId: id, detail: `开放API·${req.openAuth.tokenName} 修改订阅 #${id}` });
    res.json({ ok: true, id, subscription: subscriptionPublic(fetchSubscriptionRow(ledgerId, id)) });
  } catch (e) {
    handleError(res, e);
  }
});

/* ------------------------------- 周期账单 ------------------------------- */

function recurringView(r) {
  let payloadObj = [];
  try { payloadObj = JSON.parse(r.payload || '[]'); } catch { payloadObj = []; }
  const payload = Array.isArray(payloadObj) ? payloadObj : (payloadObj && Array.isArray(payloadObj.items) ? payloadObj.items : [payloadObj]);
  return {
    id: r.id, name: r.name, frequency: r.frequency, interval_n: r.interval_n,
    day_of_month: r.day_of_month || null,
    weekday: r.weekday === null || r.weekday === undefined ? null : r.weekday,
    next_run_at: r.next_run_at, last_run_at: r.last_run_at || null,
    auto_post: !!r.auto_post, is_active: !!r.is_active,
    items: payload.map((i) => ({
      type: i.type || 'expense',
      amount_cents: Number(i.amount_cents) || 0,
      account_id: i.account_id || null, category_id: i.category_id || null,
      note: i.note || '', merchant: i.merchant || '',
    })),
    total_cents: payload.reduce((s, i) => s + (Number(i.amount_cents) || 0), 0),
  };
}

function buildRecurringItems(ledgerId, body, createdAccounts, fallbackName) {
  const rawItems = Array.isArray(body.items) && body.items.length
    ? body.items
    : (body.amount !== undefined ? [body] : []);
  if (!rawItems.length) throw new ApiError(400, 'BAD_REQUEST', '请提供 items（至少一项金额）或 amount');
  const items = [];
  for (const it of rawItems) {
    const amt = centsField(it, 'amount_cents', 'amount');
    if (!amt || amt <= 0) throw new ApiError(400, 'INVALID_AMOUNT', '每个条目都需要 amount（元，正数）');
    const type = normType(it.type, 'expense');
    if (!type) throw new ApiError(400, 'INVALID_TYPE', `未知交易类型：${it.type}`);
    let categoryId = null;
    if (it.category_id) {
      categoryId = validCategoryId(ledgerId, it.category_id);
      if (!categoryId) throw new ApiError(400, 'UNKNOWN_CATEGORY', `未找到分类 id：${it.category_id}`);
    } else if (it.category) {
      const c = resolveCategory(ledgerId, it.category, fd.kindOf(type));
      if (!c) throw new ApiError(400, 'UNKNOWN_CATEGORY', `未找到分类：${it.category}`);
      categoryId = Number(c.id);
    }
    let accountId = null;
    if (it.account_id) {
      accountId = resolveAccount(ledgerId, it.account_id, { autoCreate: false });
      if (!accountId) throw new ApiError(400, 'UNKNOWN_ACCOUNT', `未找到账户 id：${it.account_id}`);
    } else if (it.account) {
      accountId = resolveAccount(ledgerId, it.account, { created: createdAccounts });
    }
    items.push({
      type, amount_cents: amt, category_id: categoryId, account_id: accountId,
      note: it.note ? String(it.note).slice(0, 120) : (fallbackName || ''),
      merchant: it.merchant ? String(it.merchant).slice(0, 60) : '',
      currency: String(it.currency || 'CNY').toUpperCase().slice(0, 8),
    });
  }
  return items;
}

router.post('/recurring', requireWrite, (req, res) => {
  const { ledgerId, userId } = req.openAuth;
  const body = req.body || {};
  try {
    const name = String(body.name || '').trim().slice(0, 40);
    if (!name) return fail(res, 400, 'BAD_REQUEST', '请提供周期账单名称 name');
    const createdAccounts = [];
    const items = buildRecurringItems(ledgerId, body, createdAccounts, name);
    const frequency = ['daily', 'weekly', 'monthly', 'yearly'].includes(body.frequency) ? body.frequency : 'monthly';
    const intervalN = Math.max(1, Math.min(365, Number(body.interval_n) || 1));
    let next = dateStr(body.next_run_at) || todayStr();
    let guard = 0;
    while (next < todayStr() && guard++ < 400) {
      next = sch.advanceDate(next, { frequency, interval_n: intervalN, day_of_month: body.day_of_month });
    }
    const dayOfMonth = body.day_of_month ? Number(body.day_of_month) : Number(next.slice(8, 10));
    const autoPost = body.auto_post === undefined ? 1 : (body.auto_post ? 1 : 0);
    const info = run(
      `INSERT INTO recurring_rules (ledger_id, name, payload, frequency, interval_n, day_of_month, next_run_at,
        auto_post, is_active, created_at) VALUES (?,?,?,?,?,?,?,?,1,?)`,
      ledgerId, name, JSON.stringify({ items, user_id: userId }), frequency, intervalN, dayOfMonth, next, autoPost, nowStr()
    );
    const id = Number(info.lastInsertRowid);
    auth.audit(req, 'api.recurring.create', { ledgerId, entity: 'recurring', entityId: id, detail: `开放API·${req.openAuth.tokenName} 创建周期账单「${name}」` });
    res.json({ ok: true, id, accounts_created: createdAccounts, recurring: recurringView(get('SELECT * FROM recurring_rules WHERE id = ?', id)) });
  } catch (e) {
    handleError(res, e);
  }
});

router.patch('/recurring/:id', requireWrite, (req, res) => {
  const { ledgerId, userId } = req.openAuth;
  const id = Number(req.params.id);
  const r = get('SELECT * FROM recurring_rules WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!r) return fail(res, 404, 'NOT_FOUND', '周期账单不存在');
  const body = req.body || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  try {
    const name = has('name') ? (String(body.name || '').trim().slice(0, 40) || r.name) : r.name;
    const frequency = ['daily', 'weekly', 'monthly', 'yearly'].includes(body.frequency) ? body.frequency : r.frequency;
    const intervalN = has('interval_n') ? Math.max(1, Math.min(365, Number(body.interval_n) || 1)) : r.interval_n;
    let next = has('next_run_at') && dateStr(body.next_run_at) ? dateStr(body.next_run_at) : r.next_run_at;
    const dayOfMonth = has('day_of_month') ? (Number(body.day_of_month) || r.day_of_month) : r.day_of_month;
    const autoPost = has('auto_post') ? (body.auto_post ? 1 : 0) : r.auto_post;
    const isActive = has('is_active') ? (body.is_active ? 1 : 0) : r.is_active;
    let payload = r.payload;
    if (Array.isArray(body.items) || body.amount !== undefined) {
      const createdAccounts = [];
      const items = buildRecurringItems(ledgerId, body, createdAccounts, name);
      payload = JSON.stringify({ items, user_id: userId });
    }
    run(
      `UPDATE recurring_rules SET name=?, payload=?, frequency=?, interval_n=?, day_of_month=?, next_run_at=?,
        auto_post=?, is_active=? WHERE id=? AND ledger_id=?`,
      name, payload, frequency, intervalN, dayOfMonth, next, autoPost, isActive, id, ledgerId
    );
    res.json({ ok: true, id, recurring: recurringView(get('SELECT * FROM recurring_rules WHERE id = ?', id)) });
  } catch (e) {
    handleError(res, e);
  }
});

/* =============================== 附件上传 / 关联 =============================== */

/** 上传图片：Content-Type: image/* 直接二进制，或 application/json { data_url, name?, txn_id? } */
router.post('/attachments', requireWrite, async (req, res) => {
  const { ledgerId, userId } = req.openAuth;
  try {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    let dataUrl;
    let name = '';
    let txnId = Number(req.query.txn_id) || 0;
    if (ct.includes('application/json')) {
      const body = req.body || {};
      const raw = String(body.data_url || body.dataUrl || body.image || body.image_data_url || '');
      if (!raw) return fail(res, 400, 'BAD_REQUEST', '请提供 data_url（data:image/...;base64,...）');
      dataUrl = raw;
      if (body.name) name = String(body.name).slice(0, 120);
      if (body.txn_id !== undefined) txnId = Number(body.txn_id) || 0;
    } else if (ct.startsWith('image/')) {
      const buf = await readRawBody(req, MAX_IMAGE_BYTES + 1024);
      if (!buf.length) return fail(res, 400, 'BAD_REQUEST', '请求体为空（用 Content-Type: image/png 传二进制图片）');
      if (buf.length > MAX_IMAGE_BYTES) return fail(res, 413, 'IMAGE_TOO_LARGE', '单张图片请小于 8MB');
      dataUrl = `data:${ct.split(';')[0]};base64,${buf.toString('base64')}`;
      if (req.query.name) name = String(req.query.name).slice(0, 120);
    } else {
      return fail(res, 415, 'UNSUPPORTED_MEDIA_TYPE', '请用 Content-Type: image/* 传二进制图片，或 application/json 传 { data_url }');
    }

    if (txnId) {
      const t = get('SELECT id FROM transactions WHERE id = ? AND ledger_id = ? AND deleted_at IS NULL', txnId, ledgerId);
      if (!t) return fail(res, 404, 'NOT_FOUND', `交易不存在：${txnId}`);
    }
    const saved = att.saveDataUrlImage({ dataUrl, ledgerId, userId, name });
    if (txnId) att.linkImagesToTxns({ ledgerId, imageIds: [saved.id], txnIds: [txnId] });
    auth.audit(req, 'api.attachment.upload', {
      ledgerId, entity: 'attachment', entityId: saved.id,
      detail: `开放API·${req.openAuth.tokenName} 上传图片 ${saved.size} 字节` + (txnId ? `，关联交易 #${txnId}` : ''),
    });
    res.json({
      ok: true, id: saved.id, path: `/uploads/${saved.rel}`, size: saved.size, mime: saved.mime,
      txn_id: txnId || null,
    });
  } catch (e) {
    if (e instanceof ApiError) return handleError(res, e);
    return fail(res, 400, 'BAD_REQUEST', e.message || '上传失败');
  }
});

/** 把已上传的附件关联到一笔交易 */
router.post('/transactions/:id/attachments', requireWrite, (req, res) => {
  const { ledgerId } = req.openAuth;
  const txnId = Number(req.params.id);
  const t = get('SELECT id FROM transactions WHERE id = ? AND ledger_id = ? AND deleted_at IS NULL', txnId, ledgerId);
  if (!t) return fail(res, 404, 'NOT_FOUND', '交易不存在');
  const body = req.body || {};
  const ids = (Array.isArray(body.attachment_ids) ? body.attachment_ids : [body.attachment_id])
    .map(Number).filter(Boolean).slice(0, MAX_IMAGES);
  if (!ids.length) return fail(res, 400, 'BAD_REQUEST', '请提供 attachment_id 或 attachment_ids');
  for (const aid of ids) {
    if (!att.getById(ledgerId, aid)) return fail(res, 404, 'ATTACHMENT_NOT_FOUND', `附件不存在：${aid}`);
  }
  const linked = att.linkImagesToTxns({ ledgerId, imageIds: ids, txnIds: [txnId] });
  res.json({
    ok: true, transaction_id: txnId,
    attachments: ids.map((aid) => {
      const row = att.getById(ledgerId, aid);
      return { id: aid, path: row ? `/uploads/${row.rel_path}` : null, size: row ? row.size : null, txn_id: txnId };
    }),
    linked,
  });
});

/* =============================== 附件 =============================== */

/** 取回某张账单截图（需令牌；网页端 /uploads/<rel_path> 同样可直接访问） */
router.get('/attachments/:id', (req, res) => {
  const { ledgerId } = req.openAuth;
  const found = att.resolveFile(ledgerId, req.params.id);
  if (!found) return fail(res, 404, 'NOT_FOUND', '截图不存在');
  res.type(found.row.mime || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.sendFile(found.abs);
});

/* =============================== MCP 端点 =============================== */

router.use('/mcp', require('./openapi-mcp'));

/* =============================== 404 =============================== */

router.use((req, res) => fail(res, 404, 'NOT_FOUND', `接口不存在：${req.method} ${req.originalUrl}`));

module.exports = router;
module.exports.hashToken = hashToken;
module.exports.mintToken = mintToken;
