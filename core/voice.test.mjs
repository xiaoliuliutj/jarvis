import test from 'node:test'
import assert from 'node:assert/strict'
import { textForSpeech } from './voice.mjs'

test('朗读文本剥掉括号里的动作/神态描写', () => {
  const s = textForSpeech('（尾巴一甩，啪嗒啪嗒）搞定啦！工作日再也不会说主人在上班了喵～')
  assert.equal(s, '搞定啦！工作日再也不会说主人在上班了喵～')
})

test('半角括号与嵌套括号同样剥掉，正常括号内容不影响正文', () => {
  assert.equal(textForSpeech('好啦(小声)走吧'), '好啦走吧')
  assert.equal(textForSpeech('（外层（内层））正文还在'), '正文还在')
})
