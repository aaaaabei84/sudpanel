// 直接转译真实走查字段核对函数；合成日志，不访问 API、ADB 或数据库。
import assert from 'node:assert/strict'
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

const base = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const ts = createRequire(join(base, 'frontend/package.json'))('typescript')
const sourcePath = join(base, 'frontend/src/lib/walkthrough-check.ts')
const source = await readFile(sourcePath, 'utf8')
const temporary = await mkdtemp(join(tmpdir(), 'sudpanel-walkthrough-fields.'))
const checks = []
const check = (name, action) => {
  try { action(); checks.push({ name, passed: true }); console.log('PASS ' + name) }
  catch (error) { checks.push({ name, passed: false }); console.error('FAIL ' + name + ': ' + error.message) }
}
try {
  const output = ts.transpileModule(source, { fileName: sourcePath, reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } })
  if (output.diagnostics?.some(item => item.category === ts.DiagnosticCategory.Error)) throw Error('走查字段核对函数转译失败')
  const modulePath = join(temporary, 'walkthrough-check.mjs')
  await writeFile(modulePath, output.outputText)
  const { walkFieldChecks } = await import(pathToFileURL(modulePath).href)
  const status = (schema, text, keyword) => walkFieldChecks(schema, text, keyword)[0]?.status
  check('当前事件布尔值一致才提示相符', () => assert.equal(status('data.isIn=true', 'target {"data":{"isIn":true}}', 'target'), 'MATCH'))
  check('合法JSON期望值不同提示不符', () => assert.equal(status('data.isIn=false', 'target {"data":{"isIn":true}}', 'target'), 'MISMATCH'))
  check('同事件出现冲突值返回未知', () => assert.equal(status('data.isIn=true', 'target {"data":{"isIn":true}}\ntarget {"data":{"isIn":false}}', 'target'), 'UNKNOWN'))
  check('非法JSON报文不猜值', () => assert.equal(status('data.isIn=true', 'target {broken}', 'target'), 'UNKNOWN'))
  check('大整数不因解析舍入得到相符', () => assert.equal(status('id=1234567890123456789', 'target {"id":1234567890123456789}', 'target'), 'UNKNOWN'))
  check('数组索引路径和真实零值保留', () => assert.equal(status('a[0].value=0', 'target {"a":[{"value":0}]}', 'target'), 'MATCH'))
  check('没有明确等式的操作说明不自动核对', () => assert.deepEqual(walkFieldChecks('是否已经加入并且显示按钮', '{}'), []))
  check('继承原型属性不能冒充报文路径', () => assert.equal(status('constructor=true', 'target {}', 'target'), 'UNKNOWN'))
  check('布尔值和同名字符串不相等', () => assert.equal(status('isIn=false', 'target {"isIn":"false"}', 'target'), 'MISMATCH'))
  check('其它事件同路径同值不能提示相符', () => assert.equal(status('data.isIn=true', 'other {"data":{"isIn":true}}', 'target'), 'UNKNOWN'))
  check('其它事件的冲突不混入目标事件', () => assert.equal(status('data.isIn=true', 'other {"data":{"isIn":false}}\ntarget {"data":{"isIn":true}}', 'target'), 'MATCH'))
  check('明确带引号的字符串正常核对', () => assert.equal(status('status="success"', 'target {"status":"success"}', 'target'), 'MATCH'))
  check('旧seed自由说明必须人工核对而非值不符', () => {
    const result = walkFieldChecks('isIn=true（加入游戏）', 'target {"isIn":true}', 'target')[0]
    assert.equal(result.status, 'UNKNOWN'); assert.match(result.hint, /JSON 字面量/)
  })
  check('裸字符串期望值不猜为JSON字符串', () => {
    const result = walkFieldChecks('status=success', 'target {"status":"success"}', 'target')[0]
    assert.equal(result.status, 'UNKNOWN'); assert.match(result.hint, /双引号/)
  })
  const failed = checks.filter(item => !item.passed).length
  const summary = { source: 'frontend/src/lib/walkthrough-check.ts', sourceSha256: createHash('sha256').update(source).digest('hex'), total: checks.length, passed: checks.length - failed, failed, checks }
  if (process.env.SP_OUTPUT_DIR) { const { mkdir } = await import('node:fs/promises'); await mkdir(process.env.SP_OUTPUT_DIR, { recursive: true }); await writeFile(join(process.env.SP_OUTPUT_DIR, 'walkthrough-field-summary.json'), JSON.stringify(summary, null, 2)) }
  console.log(`walkthrough field checks: ${summary.passed}/${summary.total} passed`)
  process.exitCode = failed ? 1 : 0
} finally { await rm(temporary, { recursive: true, force: true }) }
