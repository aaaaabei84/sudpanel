/** Only literal path=value rules are evaluated; free-form legacy schemas remain human guidance. */
export interface WalkFieldCheck { path: string; expected: string; status: 'MATCH' | 'MISMATCH' | 'UNKNOWN'; actual: string; hint?: string }
function read(value: unknown, path: string): { found: boolean; value?: unknown } {
  const parts = path.replace(/^\$\.?/, '').replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)
  let current = value
  for (const part of parts) {
    if (current == null || typeof current !== 'object' || !Object.hasOwn(current, part)) return { found: false }
    current = (current as Record<string, unknown>)[part]
  }
  return { found: true, value: current }
}
/** JSON.parse loses duplicate keys and number spelling; reject ambiguous evidence before comparing. */
function ambiguousJson(text: string): boolean {
  const stack: (Set<string> | null)[] = []
  const tokens = [...text.matchAll(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}\[\]:,]|true|false|null/g)]
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i][0]
    if (token === '{') stack.push(new Set())
    else if (token === '[') stack.push(null)
    else if (token === '}' || token === ']') stack.pop()
    else if (token.startsWith('"') && tokens[i + 1]?.[0] === ':') {
      const key = JSON.parse(token) as string, keys = stack.at(-1)
      if (keys?.has(key)) return true
      keys?.add(key)
    } else if (/^-?\d/.test(token) && (!Number.isSafeInteger(Number(token)) || /[.eE]/.test(token))) {
      // Decimal/exponent precision cannot be proved using JS Number. Keep these as human guidance.
      return true
    }
  }
  return false
}
export function walkFieldChecks(schema: string | undefined, log: string, keyword?: string): WalkFieldCheck[] {
  if (!schema || schema.length > 20000 || log.length > 500000) return []
  const rules = schema.split(/[\n;；]/).map((line) => line.trim()).map((line) => /^([\w.$]+(?:\[\d+\][\w.$]*)*)\s*=\s*(.+)$/.exec(line)).filter((m): m is RegExpExecArray => m !== null).slice(0, 40)
  const objects: unknown[] = []
  let ambiguous = false
  for (const line of log.split('\n')) {
    if (keyword && !line.includes(keyword)) continue
    const start = line.indexOf('{'), end = line.lastIndexOf('}')
    if (start < 0 || end <= start) continue
    try {
      const text = line.slice(start, end + 1), value: unknown = JSON.parse(text)
      if (ambiguousJson(text)) ambiguous = true
      objects.push(value)
    } catch { /* Display original evidence, never invent parsed values. */ }
  }
  return rules.map((rule) => {
    const [, path, expected] = rule
    let wanted: unknown
    try { wanted = JSON.parse(expected) } catch {
      return { path, expected, status: 'UNKNOWN', actual: '期望值含自由说明或非 JSON 字面量', hint: '请用明确 JSON 字面量，例如 true、0 或带双引号的字符串；旧说明须人工核对' }
    }
    if (ambiguous || ambiguousJson(expected)) return { path, expected, status: 'UNKNOWN', actual: '需要核对原文', hint: '报文含重复键或无法保证精度的数值，不据此判相符' }
    const values = objects.map((obj) => read(obj, path)).filter((item) => item.found)
    if (!values.length) return { path, expected, status: 'UNKNOWN', actual: '未解析到该路径', hint: '请查看原文人工核对；未命中不代表业务失败' }
    const serialized = values.map((item) => JSON.stringify(item.value))
    if ((typeof wanted === 'number' && (!Number.isFinite(wanted) || !Number.isSafeInteger(wanted) && Number.isInteger(wanted))) || (wanted !== null && typeof wanted === 'object') || values.some((item) => typeof item.value === 'number' && Number.isInteger(item.value) && !Number.isSafeInteger(item.value))) return { path, expected, status: 'UNKNOWN', actual: '需要核对原文', hint: '大整数或复合结构不在辅助判定范围，避免精度损失或结构误判' }
    // Multiple conflicting reports must not become a false positive from any single matching line.
    if (new Set(serialized).size > 1) return { path, expected, status: 'UNKNOWN', actual: [...new Set(serialized)].join(' / '), hint: '多条报文值不同，请按当前操作核对' }
    const found = values[0].value
    return { path, expected, status: Object.is(found, wanted) ? 'MATCH' : 'MISMATCH', actual: serialized[0] ?? String(found) }
  })
}
