import test from 'node:test'
import assert from 'node:assert/strict'
import { splitVoiceText, sanitizeOutgoingText } from './text-filter.mjs'

test('标准 <voice> 标签：正文去标签保留内容，语音段单独提取', () => {
  const r = splitVoiceText('<voice>你好喵～</voice>\n\n正文细节')
  assert.equal(r.voiceText, '你好喵～')
  assert.equal(r.text, '你好喵～\n\n正文细节')
})

test('方括号 [voice] 变体同样识别，不把标记漏进正文', () => {
  const r = splitVoiceText('[voice]哼，才没有很开心呢[/voice]\n\n（动作）正文')
  assert.equal(r.voiceText, '哼，才没有很开心呢')
  assert.equal(r.text, '哼，才没有很开心呢\n\n（动作）正文')
  assert.ok(!r.text.includes('voice'))
})

test('全角括号与中文括号变体、大小写混用', () => {
  for (const s of [
    '＜VOICE＞嘿咻＜/VOICE＞正文',
    '【voice】嘿咻[/voice]正文',
    '［voice］嘿咻［/voice］正文',
    '〔voice〕嘿咻〔/voice〕正文',
    '< voice >嘿咻< / voice >正文',
  ]) {
    const r = splitVoiceText(s)
    assert.equal(r.voiceText, '嘿咻')
    assert.equal(r.text, '嘿咻正文')
  }
})

test('多段语音合并，顺序保持', () => {
  const r = splitVoiceText('<voice>第一句</voice>\n中间\n[voice]第二句[/voice]')
  assert.equal(r.voiceText, '第一句\n第二句')
  assert.equal(r.text, '第一句\n中间\n第二句')
})

test('只有开标记没有闭标记：语音段收到文末，正文仍去标记', () => {
  const r = splitVoiceText('[voice]就只有一句\n正文')
  assert.equal(r.voiceText, '就只有一句\n正文')
  assert.ok(!r.text.includes('voice'))
})

test('孤立闭标记只从正文去掉，不产生语音段', () => {
  const r = splitVoiceText('前面的话</voice>后面的话')
  assert.equal(r.voiceText, '')
  assert.equal(r.text, '前面的话后面的话')
})

test('无语音标记时原样返回（仅收尾空白规整）', () => {
  const r = splitVoiceText('  普通正文  ')
  assert.equal(r.voiceText, '')
  assert.equal(r.text, '普通正文')
})

test('sanitizeOutgoingText 与语音标记互不影响', () => {
  const s = sanitizeOutgoingText('[SILENT]')
  assert.equal(s.silent, true)
  const r = splitVoiceText('<voice>好的喵</voice>')
  assert.equal(r.voiceText, '好的喵')
})
