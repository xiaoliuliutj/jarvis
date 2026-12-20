import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { workspaceDir } from './paths.mjs'
import { parseTransaction, ingestLedgerEvent, readLedger } from './notify-ledger.mjs'

let seq = 0

function newPrincipal() {
  seq += 1
  return `_test_ledger_${process.pid}_${seq}`
}

function cleanup(id) {
  try { fs.rmSync(path.join(workspaceDir(id), '..'), { recursive: true, force: true }) } catch {}
}

const JD_BILL_SMS = {
  kind: 'sms_received',
  app: '短信',
  title: '10684186820500000005',
  text: '【京东金融】您本期白条账单待还760.03元，自动扣款日12月23日。24h内回复FQ将760.03元分24期还，可减免总服务费100.32元，减免后总服务费100.32元，年化费率(单利)约12.20%，本期仅需还0.00元，分期成功将短信通知，优惠今日有效。',
  at: Date.now(),
}

test('白条账单待还提醒短信不是实际花销，不入账', () => {
  assert.equal(parseTransaction(JD_BILL_SMS), null)
  const pid = newPrincipal()
  try {
    const r = ingestLedgerEvent(pid, JD_BILL_SMS)
    assert.equal(r.action, 'ignored')
    assert.equal(readLedger(pid).entries.length, 0)
  } finally { cleanup(pid) }
})

test('正常消费短信照常入账', () => {
  const sms = {
    kind: 'sms_received',
    app: '短信',
    title: '95599',
    text: '【农业银行】您尾号1234账户12月20日09:32向美团付款30.00元，余额100.00元。',
    at: Date.now(),
  }
  const tx = parseTransaction(sms)
  assert.ok(tx)
  assert.equal(tx.amount, 30)
  assert.equal(tx.direction, 'expense')
  const pid = newPrincipal()
  try {
    const r = ingestLedgerEvent(pid, sms)
    assert.equal(r.action, 'recorded')
    assert.equal(readLedger(pid).entries.length, 1)
  } finally { cleanup(pid) }
})

test('白条实际支付消费照常解析', () => {
  const sms = {
    kind: 'sms_received',
    app: '短信',
    title: '京东金融',
    text: '【京东金融】您使用京东白条支付人民币58.00元，订单已支付成功。',
    at: Date.now(),
  }
  const tx = parseTransaction(sms)
  assert.ok(tx)
  assert.equal(tx.amount, 58)
  assert.equal(tx.direction, 'expense')
})
