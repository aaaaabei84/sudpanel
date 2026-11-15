import { requiredUiUrl } from './isolated-ui.mjs'
// 页面与弹窗场景回归：真实前端/指针/截图，API与壁纸全部为合成夹具。
// SP_PLATFORM_UI_CHECK_SCRIPT="$PWD/tools/apitest-verify/page-scene-ui-check.mjs" \
// SP_PLATFORM_UI_PORT=18933 SP_PLATFORM_UI_CDP_PORT=9373 bash tools/apitest-verify/run-platform-ui.sh
// 本脚本不启动浏览器/服务，不访问数据库、ADB或业务实例；不含性能基准循环。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pixels } from './png-pixels.mjs'

const APP = requiredUiUrl('SP_APP_URL')
const CDP = requiredUiUrl('SP_CDP')
const OUTPUT = process.env.SP_OUTPUT_DIR || join(tmpdir(), 'sudpanel-page-scene-ui')
for (const raw of [APP, CDP]) {
  const url = new URL(raw), port = Number(url.port)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password
    || !Number.isInteger(port) || port < 1024 || port > 65535 || [18790, 9222, 9223].includes(port))
    throw Error('只允许独立127.0.0.1 HTTP/CDP端口，拒绝正式实例与通用调试端口')
}
if (new URL(APP).port === new URL(CDP).port) throw Error('HTTP/CDP端口必须不同')
await mkdir(OUTPUT, { recursive: true })
const target = await (await fetch(CDP + '/json/new?about:blank', { method: 'PUT' })).json()
if (!target.webSocketDebuggerUrl) throw Error('无法建立独立验证标签')
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
let sequence = 0, scriptId
const pending = new Map(), checks = [], evidence = {}, errors = [], blocked = []
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence
  const context = method + (method === 'Runtime.evaluate' ? '\nexpression: ' + String(params.expression).slice(0, 4000) : '')
  const timer = setTimeout(() => { pending.delete(id); reject(Error('CDP deadline: ' + context)) }, 15000)
  pending.set(id, message => {
    clearTimeout(timer)
    if (message.error) reject(Error(context + '\n' + JSON.stringify(message.error)))
    else resolve(message.result)
  })
  ws.send(JSON.stringify({ id, method, params }))
})
const ev = async expression => {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails) throw Error('Runtime.evaluate\nexpression: ' + expression.slice(0, 4000) + '\n' + JSON.stringify(result.exceptionDetails))
  return result.result?.value
}
const evFn = (fn, arg) => ev('(' + fn.toString() + ')(' + JSON.stringify(arg) + ')')
ws.addEventListener('message', event => {
  const message = JSON.parse(event.data)
  if (pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id) }
  if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text)
  if (message.method !== 'Fetch.requestPaused') return
  const { requestId, request } = message.params
  void (async () => {
    const url = new URL(request.url)
    if (url.origin === new URL(APP).origin && url.pathname === '/api/appearance/background' && request.method === 'GET') {
      const image = await evFn(hash => window.appearanceFixture.imageResponse(hash), url.searchParams.get('sha256'))
      await send('Fetch.fulfillRequest', { requestId, responseCode: image.status,
        responseHeaders: [{ name: 'Content-Type', value: image.contentType }, { name: 'Cache-Control', value: 'no-store' }], body: image.base64 })
      return
    }
    const allowed = url.origin === new URL(APP).origin && !url.pathname.startsWith('/api/')
    if (!allowed) blocked.push({ path: url.origin + url.pathname, method: request.method })
    await send(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', allowed ? { requestId } : { requestId, errorReason: 'BlockedByClient' })
  })().catch(error => { errors.push(error.message); void send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {}) })
})
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const frames = () => ev('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(timestamp=>resolve(timestamp))))')
const wait = async expression => {
  const end = Date.now() + 15000
  while (Date.now() < end) {
    try { if (await ev('Boolean(' + expression + ')')) return } catch (error) {
      if (!/Execution context was destroyed|Cannot find (?:default )?execution context|Cannot find context|Inspected target navigated/i.test(error.message)) throw error
    }
    await sleep(60)
  }
  throw Error('UI deadline: ' + expression)
}
const check = (name, passed, detail) => {
  checks.push({ name, passed: !!passed, ...(detail === undefined ? {} : { detail }) })
  console.log((passed ? 'PASS ' : 'FAIL ') + name)
}
const pointer = async (point, click = false) => {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y })
  if (click) for (const type of ['mousePressed', 'mouseReleased'])
    await send('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'left', clickCount: 1 })
  await frames()
}
const clickExpression = async expression => {
  await wait('!!(' + expression + ')')
  const point = await evFn(expression => {
    const element = (0, eval)(expression)
    element.scrollIntoView({ block: 'nearest' })
    const r = element.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
    if (!r.width || !r.height || !element.contains(document.elementFromPoint(x, y))) throw Error('控件不可命中: ' + expression)
    return { x, y }
  }, expression)
  await pointer(point, true)
}
const card = title => '[...document.querySelectorAll("[data-slot=card][role=button]")].find(e=>e.textContent.includes(' + JSON.stringify(title) + '))'
const navigate = async page => {
  await clickExpression('[...document.querySelectorAll("[data-slot=sidebar-menu-button]")].find(e=>e.textContent.trim()===' + JSON.stringify(page === 'perf' ? '性能测试' : '接口测试') + ')')
  await wait('location.hash.startsWith(' + JSON.stringify('#/' + page) + ')')
  await frames()
}
const pageGeometry = () => evFn(() => {
  const main = document.querySelector('.app-main > main')
  return { width: main.clientWidth, scrollTop: main.scrollTop, documentWidth: document.documentElement.scrollWidth, viewport: innerWidth }
})
const capture = async name => {
  await frames()
  const result = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  const png = Buffer.from(result.data, 'base64')
  await writeFile(join(OUTPUT, name + '.png'), png)
  return pixels(png)
}
const meanDelta = (a, b, area) => {
  const x0 = Math.ceil(area.x), y0 = Math.ceil(area.y), x1 = Math.floor(area.x + area.width), y1 = Math.floor(area.y + area.height)
  if (a.width !== b.width || a.height !== b.height || x0 < 0 || y0 < 0 || x1 > a.width || y1 > a.height || x1 <= x0 || y1 <= y0)
    throw Error('像素取样区域无效')
  let delta = 0, count = 0
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) for (let c = 0; c < 3; c++) {
    delta += Math.abs(a.data[(y * a.width + x) * a.channels + c] - b.data[(y * b.width + x) * b.channels + c]); count++
  }
  return delta / count
}
function installSceneFixture() {
  const f = window.appearanceFixture
  const s = window.pageSceneFixture = { progressReads: 0, gameReads: 0, loopReads: 0, checkReads: 0 }
  const settings = { schemaVersion: 1, mode: 'dark', backgroundA: '#93c5fd', backgroundB: '#f9a8d4',
    accent: '#2563eb', controlOpacity: 0, surfaceOpacity: 45, blur: 20, radius: 24, shadow: 45, reducedEffects: false }
  const actual = window.fetch
  const reply = body => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
  const run = { id: 901, mode: 'NORMAL', status: 'RUNNING', gameQueue: '1', gameNames: ['合成游戏1'],
    startTime: '2026-10-30T00:00:00Z', loopCount: 10 }
  window.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href)
    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase()
    if (url.origin !== location.origin || method !== 'GET') return actual(input, init)
    if (url.pathname === '/api/appearance') {
      await f.ready
      f.saved = { revision: 11, configured: true, settings,
        background: sessionStorage.getItem('__page_scene_no_image') === 'true' ? null : f.synthetic.pngMeta }
      return reply(f.saved)
    }
    if (url.pathname === '/api/devices') return reply([])
    if (url.pathname === '/api/perf/games') {
      s.gameReads++
      return reply(Array.from({ length: 20 }, (_, i) => ({ id: i + 1, name: '合成游戏' + (i + 1), shortName: '合成' + (i + 1) })))
    }
    if (url.pathname === '/api/perf/runs/page') return reply({ items: [run], hasMore: false, nextCursor: null })
    if (url.pathname === '/api/perf/runs/active') return reply([run])
    if (url.pathname === '/api/perf/runs/901') return reply(run)
    if (url.pathname === '/api/perf/runs/901/progress') {
      s.progressReads++
      return reply({ runId: 901, status: 'RUNNING', message: 'SCENE_PROGRESS', totalGames: 20, currentGameIdx: 0, currentLoop: 2 })
    }
    if (url.pathname === '/api/perf/runs/901/games/1/loops') { s.loopReads++; return reply([]) }
    if (url.pathname === '/api/perf/runs/901/games/1/checks') { s.checkReads++; return reply([]) }
    if (url.pathname === '/api/perf/runs/901/games/1/growth-curves') return reply({ curves: [], totalOk: 0 })
    if (url.pathname === '/api/apitest/secrets' || url.pathname.endsWith('/http-profiles')) return reply([])
    if (url.pathname === '/api/apitest/vars') return reply({ base: [{ name: 'base', value: 'https://example.invalid' }],
      header: Array.from({ length: 5 }, (_, i) => ({ name: 'header' + i, value: 'value' })),
      body: Array.from({ length: 10 }, (_, i) => ({ name: 'body' + i, value: 'value' })) })
    return actual(input, init)
  }
}
const openNested = async () => {
  await wait('!!(' + card('用例管理') + ')')
  await clickExpression(card('用例管理'))
  await wait('!!document.querySelector("[data-testid=case-manager-dialog]")')
  await clickExpression(card('环境设置'))
  await wait('!!document.querySelector("[data-testid=env-cards]")')
  evidence.entry = await evFn(() => {
    window.pageSceneDialog = document.querySelector('[data-testid=env-cards]').closest('[role=dialog]')
    const e = window.pageSceneDialog, r = e.getBoundingClientRect(), css = getComputedStyle(e)
    return { width: r.width, offsetWidth: e.offsetWidth, scale: css.scale, enterScale: css.getPropertyValue('--tw-enter-scale').trim(),
      keyframes: e.getAnimations().flatMap(a => a.effect?.getKeyframes() || []) }
  })
  const scale = evidence.entry.enterScale
  const scaleValue = scale.endsWith('%') ? parseFloat(scale) / 100 : Number(scale)
  check('二级弹窗没有缩放入场', (!scale || scaleValue === 1)
    && Math.abs(evidence.entry.width - evidence.entry.offsetWidth) < .5, evidence.entry)
  await pointer({ x: 1, y: 1 })
  await sleep(350)
  await wait('window.pageSceneDialog?.dataset.liquidScene==="true"&&window.pageSceneDialog.style.getPropertyValue("--liquid-refraction").includes("url(")&&[...window.pageSceneDialog.querySelectorAll("[data-liquid-option-glass=true]")].every(e=>e.style.getPropertyValue("--liquid-refraction").includes("url("))')
  await frames()
}
const regions = () => evFn(() => {
  const e = window.pageSceneDialog, r = e.getBoundingClientRect()
  const parent = document.querySelector('[data-testid=case-manager-dialog]'), p = parent.getBoundingClientRect()
  return { center: { x: r.x + 70, y: r.y + 70, width: r.width - 140, height: r.height - 140 },
    edge: { x: r.x + 3, y: r.y + 35, width: 10, height: r.height - 70 },
    parent: { x: p.x + 22, y: p.y + p.height / 2, width: 20, height: 24 } }
})
const isolation = async label => {
  const area = await regions()
  await evFn(() => {
    const marker = document.createElement('div'); marker.id = 'page-scene-marker'
    marker.style.cssText = 'position:absolute;inset:0;background:#ff0066;z-index:5;pointer-events:none'
    document.querySelector('[data-testid=case-manager-dialog]').append(marker)
  })
  await sleep(180)
  const a = await capture(label + '-parent-magenta')
  await ev('document.querySelector("#page-scene-marker").style.background="#00ff44"')
  await sleep(180)
  const b = await capture(label + '-parent-green')
  const result = { center: meanDelta(a, b, area.center), edge: meanDelta(a, b, area.edge), marker: meanDelta(a, b, area.parent) }
  check(label + '父窗口标记真实改变截图', result.marker > 10, result)
  check(label + '二级窗中心不混父UI', result.center < .15, result)
  check(label + '二级窗边带不混父UI', result.edge < .15, result)
  await ev('document.querySelector("#page-scene-marker").remove()')
  return result
}
try {
  await send('Page.enable'); await send('Runtime.enable'); await send('Page.bringToFront')
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
  const fixture = await readFile(new URL('./flicker-fixture.js', import.meta.url), 'utf8')
  scriptId = (await send('Page.addScriptToEvaluateOnNewDocument', { source: fixture + ';\n(' + installSceneFixture.toString() + ')()' })).identifier
  await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
  await send('Page.navigate', { url: new URL('#/apitest', APP).href })
  await wait('!!window.pageSceneFixture&&document.documentElement?.dataset.customBackground==="true"&&!!(' + card('用例管理') + ')')
  evidence.pages = [await pageGeometry()]

  await navigate('perf')
  await ev('location.hash="/perf?runId=901&gameId=1"')
  await wait('!!document.querySelector("[data-liquid-option=game-row]")&&window.pageSceneFixture.progressReads>0&&window.pageSceneFixture.loopReads>0&&window.pageSceneFixture.checkReads>0')
  const perfHistory = await send('Page.getNavigationHistory')
  const perfHistoryEntry = perfHistory.entries[perfHistory.currentIndex].id
  evidence.pages.push(await pageGeometry())
  await ev('window.pageScenePerfNode=document.querySelector("[data-liquid-option=game-row]");void 0')
  await navigate('apitest'); await sleep(250)
  const hiddenReads = await ev('window.pageSceneFixture.progressReads')
  const hiddenLoops = await ev('window.pageSceneFixture.loopReads')
  const hiddenChecks = await ev('window.pageSceneFixture.checkReads')
  await sleep(3400)
  check('性能页隐藏后停止前端进度轮询', await ev('window.pageSceneFixture.progressReads') === hiddenReads)
  // 使用真实浏览历史恢复同一run/game，避免侧栏默认入口清空URL选择造成假阴性。
  await send('Page.navigateToHistoryEntry', { entryId: perfHistoryEntry })
  await wait('location.hash==="#/perf?runId=901&gameId=1"&&window.pageSceneFixture.progressReads>' + hiddenReads)
  await wait('window.pageSceneFixture.loopReads>' + hiddenLoops + '&&window.pageSceneFixture.checkReads>' + hiddenChecks)
  evidence.performance = await ev('({...window.pageSceneFixture})')
  check('返回同一run/game重新读取loops与checks', evidence.performance.loopReads > hiddenLoops && evidence.performance.checkReads > hiddenChecks,
    { before: { loops: hiddenLoops, checks: hiddenChecks }, after: evidence.performance })
  check('性能页回访保留原列表节点', await ev('window.pageScenePerfNode===document.querySelector("[data-liquid-option=game-row]")'))
  evidence.pages.push(await pageGeometry())
  check('切页主区宽度稳定且无文档水平溢出', evidence.pages.every(p => p.width === evidence.pages[0].width && p.documentWidth <= p.viewport), evidence.pages)
  await navigate('apitest')
  await openNested()
  evidence.isolation = await isolation('wallpaper')

  // 有界的静置几何采样属于正确性判据，不采集性能基准或物理FPS。
  evidence.idle = await evFn(() => new Promise(resolve => {
    const samples = [], e = window.pageSceneDialog
    const sample = () => {
      const r = e.getBoundingClientRect()
      samples.push({ x: r.x, y: r.y, width: r.width, height: r.height })
      if (samples.length < 16) requestAnimationFrame(sample); else resolve(samples)
    }
    requestAnimationFrame(sample)
  }))
  const first = evidence.idle[0]
  check('二级窗口静置位置与尺寸稳定', evidence.idle.every(r => ['x', 'y', 'width', 'height'].every(k => Math.abs(r[k] - first[k]) < .25)))
  check('二级窗口位于视口中心', Math.abs(first.x + first.width / 2 - 720) < 1 && Math.abs(first.y + first.height / 2 - 500) < 1)

  const area = await regions()
  const beforeScroll = await capture('wallpaper-before-scroll')
  const edgeLevels = []
  for (let strip = 0; strip < 12; strip++) {
    let sum = 0, count = 0
    const y0 = Math.ceil(area.edge.y + area.edge.height * strip / 12), y1 = Math.floor(area.edge.y + area.edge.height * (strip + 1) / 12)
    for (let y = y0; y < y1; y++) for (let x = Math.ceil(area.edge.x); x < area.edge.x + area.edge.width; x++)
      for (let c = 0; c < 3; c++) { sum += beforeScroll.data[(y * beforeScroll.width + x) * beforeScroll.channels + c]; count++ }
    edgeLevels.push(sum / count)
  }
  evidence.wallpaperRange = Math.max(...edgeLevels) - Math.min(...edgeLevels)
  evidence.wallpaperReads = await ev('window.appearanceFixture.imageReads.length')
  check('API合成壁纸真实显示为非平坦像素', evidence.wallpaperReads > 0 && evidence.wallpaperRange > 6, evidence.wallpaperRange)
  const wheel = await evFn(() => {
    const e = [...window.pageSceneDialog.querySelectorAll('*')].find(e => /auto|scroll/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 50)
    if (!e) throw Error('夹具未制造可滚动的环境内容')
    window.pageSceneScroller = e
    const r = e.getBoundingClientRect()
    return { x: r.right - 20, y: r.top + r.height / 2, top: e.scrollTop }
  })
  await pointer(wheel)
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: wheel.x, y: wheel.y, deltaX: 0, deltaY: 260 })
  await wait('window.pageSceneScroller.scrollTop>' + (wheel.top + 20))
  await pointer({ x: 1, y: 1 }); await sleep(250)
  const afterScroll = await capture('wallpaper-after-scroll')
  evidence.scrollEdgeDelta = meanDelta(beforeScroll, afterScroll, area.edge)
  check('真实滚轮滚动时原始壁纸视口坐标保持', evidence.scrollEdgeDelta < .2, evidence.scrollEdgeDelta)

  await ev('sessionStorage.setItem("__page_scene_no_image","true")')
  await send('Page.reload', { ignoreCache: true })
  await wait('!!window.pageSceneFixture&&document.documentElement?.dataset.customBackground==="false"&&!!(' + card('用例管理') + ')')
  await openNested()
  evidence.noImageIsolation = await isolation('no-wallpaper')
  const noImage = await capture('no-wallpaper-readable')
  const title = await evFn(() => {
    const range = document.createRange()
    range.selectNodeContents(window.pageSceneDialog.querySelector('[data-slot=dialog-title]'))
    const r = range.getBoundingClientRect()
    return { x: r.x, y: r.y, width: r.width, height: r.height }
  })
  const luminance = []
  for (let y = Math.ceil(title.y); y < Math.floor(title.y + title.height); y++)
    for (let x = Math.ceil(title.x); x < Math.floor(title.x + title.width); x++) {
      const values = [0, 1, 2].map(c => { const s = noImage.data[(y * noImage.width + x) * noImage.channels + c] / 255; return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4 })
      luminance.push(values[0] * .2126 + values[1] * .7152 + values[2] * .0722)
    }
  luminance.sort((a, b) => a - b)
  evidence.noImageContrast = (luminance[Math.floor(luminance.length * .95)] + .05) / (luminance[Math.floor(luminance.length * .05)] + .05)
  check('无壁纸时真实标题像素仍清晰可读', Number.isFinite(evidence.noImageContrast) && evidence.noImageContrast >= 4.5, evidence.noImageContrast)
  evidence.fixture = await ev('({scene:window.pageSceneFixture,unexpected:window.appearanceFixture.unexpected})')
  check('没有漏出的API、外网或页面异常', blocked.length === 0 && errors.length === 0 && evidence.fixture.unexpected.length === 0,
    { blocked, errors, unexpected: evidence.fixture.unexpected })
} catch (error) {
  check('脚本完整执行', false, error.stack)
} finally {
  await writeFile(join(OUTPUT, 'page-scene-summary.json'), JSON.stringify({ total: checks.length, passed: checks.filter(check => check.passed).length, failed: checks.filter(check => !check.passed).length, checks, evidence, blocked, errors }, null, 2))
  try { await send('Page.navigate', { url: 'about:blank' }); await send('Fetch.disable'); if (scriptId) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }) } catch { /* 保留原始失败证据 */ }
  ws.close()
  await fetch(CDP + '/json/close/' + target.id).catch(() => {})
}
console.log('页面场景证据：' + OUTPUT)
if (checks.some(check => !check.passed)) process.exitCode = 1
