/**
 * 心情结算器（LLM 版）
 *
 * 替代 core/mood.mjs 里的关键词规则：每次聊天回合结束后，用一个轻量模型调用
 * 判断「这次互动让 Jarvis 心情变化多少」，异步写入 mood.json，下一回合生效。
 *
 * 设计约束：
 *   - 不阻塞回复（fire-and-forget）
 *   - 失败静默（不影响正常对话）
 *   - 只输出 JSON：{ delta, reason }
 */

const JUDGE_SYSTEM = `你是 Jarvis（猫娘助手）的心情结算器。根据【用户消息】和【Jarvis 的回复】，判断这次互动让 Jarvis 的心情变化多少。

规则：
- 被夸/感谢/关心/道歉/哄/投喂：+0.6 ~ +1.2
- 被凶/命令式催促/冷落/敷衍/抓尾巴/吃醋/被冤枉/违诺：-0.3 ~ -1.2
- 普通任务、中性交流、系统通知：0
- 参考当前心情：已经很低时不轻易再大幅下降，已经很高时不轻易大幅上升。
- 不要被字面词误导，结合语境判断（反讽、玩笑、撒娇要区分）。

只输出 JSON：{"delta": 数字（-1.2 ~ 1.2）, "reason": "不超过20字的原因"}。不要输出其他内容。`

export async function judgeMoodDelta({
  apiKey,
  baseUrl,
  authMode = 'both',
  model,
  userText,
  assistantText,
  currentMood = 0,
}) {
  const text = String(userText || '').trim()
  if (!text || !apiKey || !model) return null

  const base = String(baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '')
  const endpoint = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`
  const headers = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
  }
  if (authMode === 'auth_token') {
    headers.authorization = `Bearer ${apiKey}`
  } else if (authMode === 'api_key') {
    headers['x-api-key'] = apiKey
  } else {
    headers['x-api-key'] = apiKey
    headers.authorization = `Bearer ${apiKey}`
  }

  const prompt = [
    `【当前心情】${Number(currentMood) || 0}`,
    `【用户消息】${text.slice(0, 2000)}`,
    `【Jarvis 回复】${String(assistantText || '').slice(0, 1000)}`,
  ].join('\n')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20000)
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        max_tokens: 120,
        temperature: 0,
        system: JUDGE_SYSTEM,
        messages: [{ role: 'user', content: prompt }],
      }),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const data = await response.json()
    const out = (data.content || [])
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim()
    const match = out.match(/\{[\s\S]*\}/)
    if (!match) return null
    const parsed = JSON.parse(match[0])
    const delta = Math.max(-1.2, Math.min(1.2, Number(parsed.delta) || 0))
    return { delta, reason: String(parsed.reason || '').slice(0, 40) }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}
