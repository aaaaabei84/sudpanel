// 实际实时曲线数据转换函数的边界回归；虚构采样，不访问 API / ADB / 数据库。
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

const base = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const req = createRequire(join(base, 'frontend/package.json'))
const ts = req('typescript')
const sourcePath = join(base, 'frontend/src/lib/perf-live.ts')
const source = await readFile(sourcePath, 'utf8')
const temporary = await mkdtemp(join(tmpdir(), 'sudpanel-perf-live-functions.'))
const checks = []
const check = (name, work) => {
  try { work(); checks.push({ name, passed: true }); console.log('PASS ' + name) }
  catch (error) { checks.push({ name, passed: false }); console.error('FAIL ' + name + ': ' + error.message) }
}
try {
  const result = ts.transpileModule(source, { fileName: sourcePath, reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } })
  if (result.diagnostics?.some(item => item.category === ts.DiagnosticCategory.Error)) throw Error('实时曲线数据函数转译失败')
  const modulePath = join(temporary, 'perf-live.mjs')
  await writeFile(modulePath, result.outputText)
  const { livePoints, liveMb, liveTime, LIVE_MEMORY } = await import(pathToFileURL(modulePath).href)
  const windowFor = samples => ({ streamId: 'MOCK-STREAM', gameId: 501, loopNo: 1, state: 'SAMPLING', sampleIntervalMs: 1000, capacity: 300, totalSamples: samples.length, evictedSamples: 0, samples: samples.map((sample, index) => ({ index, sample: { tsMillis: 1792368000000 + index * 1000, ...sample } })) })
  check('空窗口不伪造采样点或时间轴', () => assert.deepEqual(livePoints(), { timed: false, points: [] }))
  check('单核240%、8核正确折算整机30%，保留单核原值', () => {
    const p = livePoints(windowFor([{ cpuPercent: 240, cpuCores: 8 }])).points[0]
    assert.equal(p.cpuSystem, 30); assert.equal(p.cpuSingle, 240)
  })
  check('每一点按自己的在线核数换算', () => {
    const points = livePoints(windowFor([{ cpuPercent: 240, cpuCores: 4 }, { cpuPercent: 240, cpuCores: 8 }])).points
    assert.deepEqual(points.map(p => p.cpuSystem), [60, 30])
  })
  check('没有核数时整机未知，单核仍显示原值', () => {
    for (const cpuCores of [null, undefined, 0, -1, NaN, Infinity, '8']) {
      const point = livePoints(windowFor([{ cpuPercent: 120, cpuCores }])).points[0]
      assert.equal(point.cpuSystem, null); assert.equal(point.cpuSingle, 120)
    }
  })
  check('PSS/RSS与六个分项从KB转换MB', () => {
    const point = livePoints(windowFor([{ pssKb: 1536, rssKb: 2048, javaHeapKb: 1024, nativeHeapKb: 3072, graphicsKb: 4096, codeKb: 512, privateOtherKb: 256, systemKb: 128 }])).points[0]
    assert.deepEqual([point.pss, point.rss, point.java, point.native, point.graphics, point.code, point.other, point.system], [1.5, 2, 1, 3, 4, 0.5, 0.25, 0.13])
  })
  check('CPU和全部内存项真实0保持为0', () => {
    const point = livePoints(windowFor([{ cpuPercent: 0, cpuCores: 8, pssKb: 0, rssKb: 0, javaHeapKb: 0, nativeHeapKb: 0, graphicsKb: 0, codeKb: 0, privateOtherKb: 0, systemKb: 0 }])).points[0]
    for (const key of ['cpuSystem', 'cpuSingle', 'pss', 'rss', 'java', 'native', 'graphics', 'code', 'other', 'system']) assert.equal(point[key], 0)
  })
  check('缺值、负数、NaN、Infinity及字符串都留空而非0', () => {
    for (const invalid of [null, undefined, -1, NaN, Infinity, '1024']) {
      const point = livePoints(windowFor([{ cpuPercent: invalid, cpuCores: 8, pssKb: invalid, rssKb: invalid, javaHeapKb: invalid, nativeHeapKb: invalid, graphicsKb: invalid, codeKb: invalid, privateOtherKb: invalid, systemKb: invalid }])).points[0]
      for (const key of ['cpuSystem', 'cpuSingle', 'pss', 'rss', 'java', 'native', 'graphics', 'code', 'other', 'system']) assert.equal(point[key], null)
    }
  })
  check('单调偏移转换秒并保留毫秒分辨率', () => {
    const result = livePoints(windowFor([{ quality: { offsetMs: 0 } }, { quality: { offsetMs: 1534 } }]))
    assert.equal(result.timed, true); assert.deepEqual(result.points.map(p => p.x), [0, 1.534])
  })
  check('逐点保留自身时间戳，不能用横轴偏移推算', () => {
    const samples = windowFor([{ tsMillis: 1234567890, quality: { offsetMs: 0 } }, { tsMillis: null, quality: { offsetMs: 250 } }])
    assert.deepEqual(livePoints(samples).points.map(p => p.tsMillis), [1234567890, null])
  })
  check('采样时间展示本地日期和毫秒，跨日及250ms采样能区分', () => {
    const before = new Date(2026, 9, 20, 23, 59, 59, 750).getTime()
    assert.equal(liveTime(before), '2026-10-20 23:59:59.750')
    assert.equal(liveTime(before + 250), '2026-10-21 00:00:00.000')
  })
  check('无效或缺失采样时刻明确未记录，不冒用当前时间', () => {
    for (const invalid of [null, undefined, -1, NaN, Infinity, '123', 9e20]) assert.equal(liveTime(invalid), '未记录')
    assert.notEqual(liveTime(0), '未记录')
  })
  check('任一点偏移缺失，整张图使用样本索引而不混轴', () => {
    const data = windowFor([{ quality: { offsetMs: 0 } }, { quality: { offsetMs: null } }, { quality: { offsetMs: 2000 } }])
    data.samples.forEach((entry, i) => { entry.index = i + 17 })
    const result = livePoints(data)
    assert.equal(result.timed, false); assert.deepEqual(result.points.map(p => p.x), [17, 18, 19])
  })
  check('时钟偏移倒退时降级为索引，不绘制倒退时间线', () => {
    const result = livePoints(windowFor([{ quality: { offsetMs: 2000 } }, { quality: { offsetMs: 1000 } }]))
    assert.equal(result.timed, false); assert.deepEqual(result.points.map(p => p.x), [0, 1])
  })
  check('环形窗口淘汰后保留原始序号及真实时间', () => {
    const data = windowFor([{ quality: { offsetMs: 300000 } }, { quality: { offsetMs: 301000 } }])
    data.samples[0].index = 300; data.samples[1].index = 301; data.evictedSamples = 300; data.totalSamples = 302
    const result = livePoints(data)
    assert.deepEqual(result.points.map(p => [p.index, p.x]), [[300, 300], [301, 301]])
  })
  check('相邻缺失保留null断点，不插值或复用上一值', () => {
    const result = livePoints(windowFor([{ pssKb: 1024 }, { pssKb: null }, { pssKb: 3072 }]))
    assert.deepEqual(result.points.map(p => p.pss), [1, null, 3])
  })
  check('内存分项完整覆盖六种独立来源', () => {
    assert.deepEqual(LIVE_MEMORY.map(item => item.field), ['javaHeapKb', 'nativeHeapKb', 'graphicsKb', 'codeKb', 'privateOtherKb', 'systemKb'])
  })
  check('转换不更改原采样对象', () => {
    const data = windowFor([{ quality: { offsetMs: 0 }, pssKb: 1024 }])
    const original = structuredClone(data)
    livePoints(data); assert.deepEqual(data, original)
  })
  check('公共单位转换保留真实小数与缺失', () => {
    assert.equal(liveMb(1024), 1); assert.equal(liveMb(0), 0); assert.equal(liveMb(null), null)
  })
} finally {
  await rm(temporary, { recursive: true, force: true })
  const failed = checks.filter(item => !item.passed).length
  console.log(JSON.stringify({ total: checks.length, passed: checks.length - failed, failed, sourceSha256: createHash('sha256').update(source).digest('hex'), apiCalls: 0, deviceCommands: 0, temporaryModulesRemoved: true }))
  process.exitCode = failed ? 1 : 0
}
