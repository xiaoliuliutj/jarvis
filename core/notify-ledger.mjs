/**
 * 支付通知自动记账（device_event: sms_received / payment_notification）。
 *
 * 流程：解析金额/方向/商户/渠道 → 跨来源去重合并（同一笔钱可能同时有微信支付通知、
 * 银行短信、银行 App 通知）→ 按用途分类（不按金额）→ 写入 workspace/记账/账目.json。
 *
 * 规则（主人 2026-12-19 确认）：
 *   - 支出是否提醒看用途，不看金额：外卖/买菜/日用品/普通网购 → 只记账不提醒；
 *     出行差旅（火车票、机票、酒店、打车、加油、门票…）→ 记账 + 告诉主人；
 *     收入/退款 → 只记账。
 *   - 去重：金额一致 + 时间差 ≤5 分钟 + 渠道兼容（银行短信写「财付通/微信支付」↔ 微信支付通知）。
 *   - 同来源重复推送：按内容指纹 2 分钟内去重。
 *
 * 本模块只依赖 paths/logger，不依赖 network/LLM，bridge 的 device_event 处理里同步调用。
 */

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { workspaceDir } from './paths.mjs'

const LEDGER_DIR_NAME = '记账'
const LEDGER_FILE_NAME = '账目.json'
const DEDUPE_WINDOW_MS = 5 * 60 * 1000
const EVENT_DEDUPE_WINDOW_MS = 2 * 60 * 1000
const RECENT_EVENTS_KEEP_MS = 24 * 3600 * 1000
const RECENT_EVENTS_MAX = 300
const SOURCE_TEXT_MAX = 500

export function ledgerFilePath(principalId) {
  return path.join(workspaceDir(principalId), LEDGER_DIR_NAME, LEDGER_FILE_NAME)
}

function emptyLedger() {
  return { version: 1, updatedAt: '', entries: [], recentEvents: [] }
}

export function readLedger(principalId) {
  try {
    const raw = JSON.parse(fs.readFileSync(ledgerFilePath(principalId), 'utf-8'))
    if (raw && Array.isArray(raw.entries)) {
      return { version: 1, updatedAt: raw.updatedAt || '', entries: raw.entries, recentEvents: Array.isArray(raw.recentEvents) ? raw.recentEvents : [] }
    }
  } catch {}
  return emptyLedger()
}

function writeLedger(principalId, ledger) {
  const file = ledgerFilePath(principalId)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  ledger.updatedAt = new Date().toISOString()
  ledger.entries.sort((a, b) => Date.parse(a.time) - Date.parse(b.time))
  fs.writeFileSync(file, JSON.stringify(ledger, null, 2), 'utf-8')
}

// ── 解析 ────────────────────────────────────────────────────────────────────

function parseMoney(text) {
  const patterns = [
    /人民币\s*(-?\d+(?:\.\d{1,2})?)/,
    /[¥￥]\s*(-?\d+(?:\.\d{1,2})?)/,
    /(-?\d+(?:\.\d{1,2})?)\s*元/,
  ]
  for (const re of patterns) {
    const m = text.match(re)
    if (!m) continue
    const raw = Number(m[1])
    if (Number.isFinite(raw) && raw !== 0) {
      return { amount: Math.round(Math.abs(raw) * 100) / 100, negative: raw < 0 }
    }
  }
  return null
}

function detectDirection(text, money) {
  if (money.negative) return 'expense'
  if (/向您/.test(text)) return 'income'
  const income = /退款|退货|退回|收款|到账|入账|收入|返现|收到/.test(text)
  const expense = /支出|消费|扣款|已支付|支付成功|付款成功|付款|支付|转账给|还款/.test(text)
  if (income && !expense) return 'income'
  if (expense && !income) return 'expense'
  if (income && expense) return /收款|到账|退款|退货|退回/.test(text) ? 'income' : 'expense'
  return null
}

function cleanMerchant(s) {
  let v = String(s || '').replace(/^[：:，,\s]+|[\s，。,]+$/g, '')
  v = v.replace(/^（特约）|^\(特约\)/g, '')
  if (!v || /尾号|账户|您|余额/.test(v)) return ''
  return v.slice(0, 30)
}

function extractMerchant(text) {
  let m = text.match(/向(.{1,24}?)完成(?:微信支付|财付通|支付宝|云闪付|银联|快捷支付|消费|退货|转账|交易)?/)
  if (m) { const v = cleanMerchant(m[1]); if (v) return v }
  m = text.match(/(?:^|】|\n|\s)([^】\n\s]{1,24}?)于\d{1,2}月\d{1,2}日/)
  if (m) { const v = cleanMerchant(m[1]); if (v) return v }
  m = text.match(/(?:向|给)(.{1,20}?)(?:付款|支付|转账)/)
  if (m) { const v = cleanMerchant(m[1]); if (v) return v }
  m = text.match(/在(.{1,20}?)(?:消费|支付)/)
  if (m) { const v = cleanMerchant(m[1]); if (v) return v }
  return ''
}

function detectChannel(text, app) {
  if (/财付通|微信支付/.test(text) || app === '微信' || app === '微信支付') return { channel: 'wechat', label: '微信支付' }
  if (/支付宝/.test(text) || app === '支付宝') return { channel: 'alipay', label: '支付宝' }
  if (/云闪付|银联/.test(text) || app === '云闪付') return { channel: 'unionpay', label: '云闪付' }
  if (/银行|尾号|掌银|账户/.test(text) || /银行/.test(app || '')) {
    return { channel: 'bank', label: app && app !== '短信' ? app : '银行卡' }
  }
  return { channel: 'other', label: app || '其他' }
}

function familiesOf(text, channel) {
  const fams = []
  if (channel === 'wechat') fams.push('wechat')
  if (channel === 'alipay') fams.push('alipay')
  if (channel === 'unionpay') fams.push('unionpay')
  if (/财付通|微信/.test(text) && !fams.includes('wechat')) fams.push('wechat')
  if (/支付宝/.test(text) && !fams.includes('alipay')) fams.push('alipay')
  if (!fams.length) fams.push('bank')
  return fams
}

// ── 分类（按用途，不看金额） ──────────────────────────────────────────────────

const CATEGORY_RULES = [
  { category: '交通出行', detail: '票务', notify: true, re: /中铁|12306|铁路|火车|高铁|动车|车票|机票|航空|航班|东航|国航|南航|海航|春秋航空|吉祥航空|厦航|深航/ },
  { category: '交通出行', detail: '住宿', notify: true, re: /酒店|宾馆|民宿|旅馆|客栈|青旅|携程|同程|飞猪|去哪儿|智行|华住|汉庭|全季|如家|亚朵/ },
  { category: '交通出行', detail: '打车', notify: true, re: /滴滴|高德打车|高德信息技术|出租车|曹操出行|T3出行|首汽约车|顺风车|享道|花小猪/ },
  { category: '交通出行', detail: '自驾', notify: true, re: /加油|中石化|中石油|中国石化|中国石油|高速|ETC|停车|充电桩|特来电|星星充电/ },
  { category: '交通出行', detail: '门票/旅游', notify: true, re: /景区|门票|景点|旅游|博物馆|乐园|迪士尼|环球影城/ },
  { category: '交通出行', detail: '公共交通', notify: false, re: /地铁|公交|一卡通|交通联合|共享单车|哈啰单车|青桔|摩拜/ },
  { category: '餐饮', detail: '外卖/餐饮', notify: false, re: /外卖|美团|饿了么|餐饮|餐厅|饭店|食堂|肯德基|麦当劳|汉堡|咖啡|星巴克|瑞幸|奶茶|蜜雪|喜茶|霸王茶姬|烧烤|火锅|小吃|面馆|快餐|烘焙|蛋糕|便利店|水果|生鲜|买菜|叮咚|盒马/ },
  { category: '购物', detail: '购物', notify: false, re: /京东|淘宝|天猫|拼多多|唯品会|抖音|得物|苏宁|超市|百货|沃尔玛|永辉|山姆|宜家|名创优品/ },
  { category: '娱乐', detail: '娱乐', notify: false, re: /电影|影城|影院|KTV|游戏|Steam|会员|爱奇艺|腾讯视频|优酷|网易云|QQ音乐|演出|大麦|猫眼|剧本杀/ },
  { category: '医疗', detail: '医疗', notify: false, re: /医院|药店|药房|大药房|挂号|体检|诊所|医药/ },
  { category: '学习', detail: '学习', notify: false, re: /书店|图书|课程|学费|培训|考试|报名费|知网/ },
  { category: '人情', detail: '转账/红包', notify: false, re: /红包|转账|礼金|份子/ },
]

export function classifyExpense(merchant, text) {
  const hay = `${merchant || ''} ${text || ''}`
  for (const rule of CATEGORY_RULES) {
    if (rule.re.test(hay)) return { category: rule.category, detail: rule.detail, notify: rule.notify }
  }
  return { category: '其他', detail: '', notify: false }
}

// ── 解析入口 ──────────────────────────────────────────────────────────────────

export function parseTransaction(event) {
  const title = String(event?.title || '').trim()
  const body = String(event?.text || '').trim()
  const text = [title, body].filter(Boolean).join(' ').trim()
  if (!text) return null
  if (/验证码|校验码/.test(text)) return null
  if (!/(支付|付款|收款|到账|消费|交易|扣款|转账|入账|退款|退货|支出)/.test(text)) return null
  const money = parseMoney(text)
  if (!money) return null
  const direction = detectDirection(text, money)
  if (!direction) return null
  const merchant = extractMerchant(text)
  const { channel, label } = detectChannel(text, event?.app || '')
  const families = familiesOf(text, channel)
  return { amount: money.amount, direction, merchant, channel, channelLabel: label, families, text }
}

// ── 入账（去重合并） ───────────────────────────────────────────────────────────

function fingerprint(event) {
  const raw = `${event.app || ''}|${event.kind || ''}|${event.title || ''}|${event.text || ''}`
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)
}

function specificFamilies(fams) {
  return (fams || []).filter(f => f && f !== 'bank')
}

function channelsCompatible(a, b) {
  const aS = specificFamilies(a)
  const bS = specificFamilies(b)
  if (!aS.length || !bS.length) return true
  return aS.some(f => bS.includes(f))
}

function makeSource(event, fp) {
  return {
    eventId: String(event.id || ''),
    kind: String(event.kind || ''),
    app: String(event.app || ''),
    title: String(event.title || '').slice(0, 120),
    text: String(event.text || '').slice(0, SOURCE_TEXT_MAX),
    at: Number(event.at) || Date.now(),
    fp,
  }
}

function buildNotifyText(entry) {
  const label = entry.merchant || entry.channelLabel || '消费'
  const d = new Date(entry.time)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const dir = entry.direction === 'income' ? '收入' : '支出'
  return `🧾 已记一笔「${entry.detail || entry.category}」${dir}：${label} ¥${Number(entry.amount).toFixed(2)}（${hh}:${mm}）`
}

/**
 * 处理一条支付相关 device_event。
 * 返回 { action: 'ignored'|'duplicate'|'recorded'|'merged', entry?, notifyText? }
 */
export function ingestLedgerEvent(principalId, event) {
  try {
    if (!principalId || !event) return { action: 'ignored' }
    if (event.kind !== 'sms_received' && event.kind !== 'payment_notification') return { action: 'ignored' }
    const tx = parseTransaction(event)
    if (!tx) return { action: 'ignored' }

    const nowMs = Number(event.at) || Date.now()
    const fp = fingerprint(event)
    const ledger = readLedger(principalId)

    // 1) 同来源重复推送（2 分钟内同指纹）
    const recent = (ledger.recentEvents || []).filter(e => nowMs - e.at < RECENT_EVENTS_KEEP_MS)
    if (recent.some(e => e.fp === fp && Math.abs(e.at - nowMs) <= EVENT_DEDUPE_WINDOW_MS)) {
      return { action: 'duplicate' }
    }
    recent.push({ fp, at: nowMs })
    ledger.recentEvents = recent.slice(-RECENT_EVENTS_MAX)

    // 2) 跨来源合并：金额一致 + 方向一致 + 5 分钟内 + 渠道兼容
    const match = ledger.entries.find(e => (
      e.direction === tx.direction
      && Math.abs(Number(e.amount) - tx.amount) < 0.005
      && Math.abs(Date.parse(e.time) - nowMs) <= DEDUPE_WINDOW_MS
      && channelsCompatible(e.families, tx.families)
    ))

    if (match) {
      if (!match.sources.some(s => s.fp === fp)) match.sources.push(makeSource(event, fp))
      if (tx.merchant && !match.merchant) match.merchant = tx.merchant
      for (const fam of tx.families || []) {
        if (!match.families.includes(fam)) match.families.push(fam)
      }
      if (!match.channelLabel && tx.channelLabel) match.channelLabel = tx.channelLabel
      // 合起来重新分类（可能从「其他」升级成「交通出行」）
      const combined = `${match.sources.map(s => `${s.title} ${s.text}`).join(' ')} ${match.merchant || ''}`
      const cls = classifyExpense(match.merchant, combined)
      match.category = cls.category
      match.detail = cls.detail
      match.notify = cls.notify && match.direction === 'expense'
      match.updatedAt = new Date().toISOString()
      let notifyText = ''
      if (match.notify && !match.notifySent) {
        match.notifySent = true
        notifyText = buildNotifyText(match)
      }
      writeLedger(principalId, ledger)
      return { action: 'merged', entry: match, notifyText }
    }

    // 3) 新入账
    const cls = classifyExpense(tx.merchant, tx.text)
    const nowIso = new Date(nowMs).toISOString()
    const notify = cls.notify && tx.direction === 'expense'
    const entry = {
      id: `led_${crypto.randomUUID().slice(0, 8)}`,
      time: nowIso,
      amount: tx.amount,
      direction: tx.direction,
      merchant: tx.merchant || '',
      channel: tx.channel,
      channelLabel: tx.channelLabel,
      families: tx.families,
      category: cls.category,
      detail: cls.detail,
      notify,
      notifySent: notify,
      sources: [makeSource(event, fp)],
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    ledger.entries.push(entry)
    writeLedger(principalId, ledger)
    return { action: 'recorded', entry, notifyText: notify ? buildNotifyText(entry) : '' }
  } catch (err) {
    return { action: 'error', error: err?.message || String(err) }
  }
}

// ── 汇总（脚本 / 问「这个月花了多少」用） ─────────────────────────────────────

export function summarizeLedger(entries, { month = '' } = {}) {
  const list = (entries || []).filter(e => {
    if (!month) return true
    const d = new Date(e.time)
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    return ym === month
  })
  let expense = 0
  let income = 0
  const byCategory = {}
  for (const e of list) {
    const amt = Number(e.amount) || 0
    if (e.direction === 'income') { income += amt; continue }
    expense += amt
    const key = e.category || '其他'
    if (!byCategory[key]) byCategory[key] = { total: 0, count: 0, details: {} }
    byCategory[key].total += amt
    byCategory[key].count += 1
    const dk = e.detail || ''
    if (dk) byCategory[key].details[dk] = (byCategory[key].details[dk] || 0) + amt
  }
  return {
    count: list.length,
    expense: Math.round(expense * 100) / 100,
    income: Math.round(income * 100) / 100,
    byCategory,
  }
}
