import { requiredUiUrl } from './isolated-ui.mjs'
// 真实隔离 Servlet + 浏览器 CRUD；不替换 fetch、不执行用例、不连接业务服务或手机。
// 启动器必须提供独立数据库及 --sudpanel.adb-path=/usr/bin/true。
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const APP = requiredUiUrl('SP_APP_URL')
const CDP = requiredUiUrl('SP_CDP')
for (const address of [APP, CDP]) {
  const url = new URL(address)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || ['18790', '9222'].includes(url.port)) throw Error('只允许独立本机 App/CDP 端口，禁止正式服务及用户 Chrome')
}
const suffix = Date.now().toString(36)
const OUTPUT = process.env.SP_OUTPUT_DIR || join(tmpdir(), 'sudpanel-scenario-private-ui-' + suffix)
const BASE = new URL('/api/apitest', APP).href
const checks = [], actions = [], network = [], forbidden = [], cleanupErrors = []
const requests = new Map()
const quote = JSON.stringify
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
await mkdir(OUTPUT, { recursive: true })
const api = async (path, method = 'GET', body, allowMissing = false) => {
  const response = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) })
  const text = await response.text()
  if (allowMissing && response.status === 404) return undefined
  if (!response.ok) throw Error(`${method} ${path}: HTTP ${response.status} ${text.slice(0, 500)}`)
  return text ? JSON.parse(text) : undefined
}
const devices = await (await fetch(new URL('/api/devices', APP), { signal: AbortSignal.timeout(20000) })).json()
if (!Array.isArray(devices) || devices.length !== 0) throw Error('需要显式禁用 ADB 的独立实例')
const meta = await (await fetch(new URL('/api/meta', APP), { signal: AbortSignal.timeout(20000) })).json()
const created = await fetch(CDP + '/json/new?' + encodeURIComponent('about:blank'), { method: 'PUT', signal: AbortSignal.timeout(20000) })
if (!created.ok) throw Error('不能创建独立浏览器页面')
const target = await created.json()
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
let sequence = 0
const pending = new Map()
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error(method + ' deadline')) }, 20000)
  pending.set(id, result => { clearTimeout(timer); result.error ? reject(Error(JSON.stringify(result.error))) : resolve(result.result) })
  ws.send(JSON.stringify({ id, method, params }))
})
ws.addEventListener('message', event => {
  const message = JSON.parse(event.data)
  if (message.id) { pending.get(message.id)?.(message); pending.delete(message.id); return }
  if (message.method === 'Network.requestWillBeSent') {
    const { requestId, loaderId, request } = message.params
    const entry = { requestId, loaderId, url: request.url.startsWith('data:') ? request.url.slice(0, request.url.indexOf(',') + 1) + '[inline bytes omitted]' : request.url, method: request.method, loaded: false }
    network.push(entry); requests.set(requestId, entry)
  }
  if (message.method === 'Network.responseReceived') {
    const entry = requests.get(message.params.requestId)
    if (entry) entry.status = message.params.response.status
  }
  if (message.method === 'Network.loadingFinished') {
    const entry = requests.get(message.params.requestId)
    if (entry) entry.loaded = true
  }
  if (message.method === 'Fetch.requestPaused') {
    const { requestId, request } = message.params
    const allowed = new URL(request.url).origin === new URL(APP).origin
    if (!allowed) forbidden.push({ url: request.url, method: request.method })
    void send(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', allowed ? { requestId } : { requestId, errorReason: 'BlockedByClient' }).catch(error => cleanupErrors.push(String(error)))
  }
})
const ev = async expression => {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails))
  return result.result.value
}
const wait = async (expression, milliseconds = 15000) => {
  const until = Date.now() + milliseconds
  while (Date.now() < until) { if (await ev(`Boolean(${expression})`)) return; await pause(40) }
  throw Error('等待失败：' + expression)
}
const check = (name, passed, evidence) => {
  checks.push({ name, passed: !!passed, evidence })
  console.log((passed ? 'PASS ' : 'FAIL ') + name)
  if (!passed) throw Error(name + '：' + JSON.stringify(evidence))
}
const click = async selector => {
  await wait(`document.querySelector(${quote(selector)})&&!document.querySelector(${quote(selector)}).matches(':disabled')`)
  const settledGeometry = async scroll => ev(`(async()=>{
    const element=document.querySelector(${quote(selector)});if(!element)return null;
    const ancestors=[];for(let parent=element.parentElement;parent;parent=parent.parentElement)ancestors.push(parent);
    const scrolls=ancestors.filter(parent=>{const style=getComputedStyle(parent);return /(auto|scroll|overlay)/.test(style.overflowY+' '+style.overflowX)});
    const list=element.closest('div[data-testid^="scenario-step-"]')?.parentElement;
    const animatedRoots=[element,...ancestors,...(list?[list]:[])];
    const moving=()=>animatedRoots.some(root=>root.getAnimations({subtree:root===list}).some(animation=>
      (animation.playState==='running'||animation.pending)&&animation.effect?.getTiming().iterations!==Infinity));
    const sample=()=>{const rect=element.getBoundingClientRect();return {x:rect.x,y:rect.y,width:rect.width,height:rect.height,scrolls:scrolls.map(parent=>[parent.scrollTop,parent.scrollLeft])}};
    const same=(a,b)=>a&&Math.abs(a.x-b.x)<0.1&&Math.abs(a.y-b.y)<0.1&&Math.abs(a.width-b.width)<0.1&&Math.abs(a.height-b.height)<0.1&&JSON.stringify(a.scrolls)===JSON.stringify(b.scrolls);
    const until=performance.now()+10000;let previous=null,stable=0,scrolled=!${scroll ? 'true' : 'false'};
    while(performance.now()<until){
      await new Promise(requestAnimationFrame);if(!element.isConnected)return null;
      if(moving()){previous=null;stable=0;continue}
      if(!scrolled){element.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});scrolled=true;previous=null;stable=0;continue}
      const current=sample();stable=same(previous,current)?stable+1:0;previous=current;
      if(stable<10)continue;
      const x=current.x+current.width/2,y=current.y+current.height/2,hit=document.elementFromPoint(x,y);
      if(current.width>0&&current.height>0&&x>=0&&y>=0&&x<innerWidth&&y<innerHeight&&(hit===element||element.contains(hit)))return {x,y,rect:current};
    }
    return null;
  })()`)
  let geometry = await settledGeometry(true)
  if (!geometry) throw Error('列表过渡和滚动完成后指针仍无法到达：' + selector)
  const observations = [geometry]
  for (let attempt = 0; attempt < 4; attempt++) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: geometry.x, y: geometry.y })
    const afterMove = await settledGeometry(false)
    if (!afterMove) throw Error('鼠标移入后目标未稳定或已离开命中区：' + selector)
    observations.push(afterMove)
    const stayed = Math.abs(afterMove.x - geometry.x) < 0.1 && Math.abs(afterMove.y - geometry.y) < 0.1
    geometry = afterMove
    if (stayed) break
    if (attempt === 3) throw Error('鼠标移入后目标位置反复变化：' + selector)
  }
  const hit = await ev(`(()=>{const element=document.querySelector(${quote(selector)}),hit=document.elementFromPoint(${geometry.x},${geometry.y});return !!element&&(hit===element||element.contains(hit))})()`)
  if (!hit) throw Error('指针按下前最后命中核对失败：' + selector)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x: geometry.x, y: geometry.y })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: geometry.x, y: geometry.y })
  actions.push({ action: 'pointerClick', selector, observations })
}
const clickText = async (text, scope = 'document') => {
  const selector = await ev(`(()=>{const element=[...(${scope}).querySelectorAll('button')].find(e=>e.textContent.trim()===${quote(text)});if(!element)return null;element.setAttribute('data-scenario-test-click','target');return '[data-scenario-test-click="target"]'})()`)
  if (!selector) throw Error('未找到按钮：' + text)
  await click(selector)
  await ev(`document.querySelector('[data-scenario-test-click="target"]')?.removeAttribute('data-scenario-test-click')`)
}
const fill = async (selector, value) => {
  await wait(`document.querySelector(${quote(selector)})`)
  await ev(`(()=>{const element=document.querySelector(${quote(selector)});Object.getOwnPropertyDescriptor(element.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(element,${quote(String(value))});element.dispatchEvent(new Event('input',{bubbles:true}))})()`)
  actions.push({ action: 'input', selector, value })
}
const choose = async (label, text, scope = '') => {
  await click(`${scope}button[role="combobox"][aria-label=${quote(label)}]`)
  await wait(`document.querySelector('[role="listbox"]')`)
  await wait(`[...document.querySelectorAll('[role="option"]')].some(e=>e.textContent.trim()===${quote(text)})`)
  const selector = await ev(`(()=>{const option=[...document.querySelectorAll('[role="option"]')].find(e=>e.textContent.trim()===${quote(text)});if(!option)return null;option.setAttribute('data-scenario-test-option','target');return '[data-scenario-test-option="target"]'})()`)
  if (!selector) throw Error('未找到选项：' + text)
  await click(selector)
  await wait(`!document.querySelector('[role="listbox"]')`)
}
const screenshot = async name => {
  const result = await send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false })
  await writeFile(join(OUTPUT, name + '.png'), Buffer.from(result.data, 'base64'))
}
const order = () => ev(`[...document.querySelectorAll('div[data-testid^="scenario-step-"]')].map(e=>e.getAttribute('data-testid').slice('scenario-step-'.length))`)
const row = key => `[data-testid=${quote('scenario-step-' + key)}]`
const openAssertions = async key => {
  const selector = `${row(key)} details[data-testid^="scenario-step-assertions-"]`
  if (!await ev(`document.querySelector(${quote(selector)}).open`)) await click(selector + ' > summary')
}
const markCleanup = async key => {
  const selector = await ev(`(()=>{const label=[...document.querySelector(${quote(row(key))}).querySelectorAll('label')].find(e=>e.textContent.trim()==='这是清理步骤');const control=label.querySelector('[role="checkbox"]');control.setAttribute('data-scenario-test-cleanup','target');return '[data-scenario-test-cleanup="target"]'})()`)
  await click(selector)
  await ev(`document.querySelector('[data-scenario-test-cleanup="target"]')?.removeAttribute('data-scenario-test-cleanup')`)
}
const changeCleanupPosition = async (key, text) => {
  const label = await ev(`document.querySelector(${quote(row(key))}).querySelector('select[aria-label$="清理位置"]').getAttribute('aria-label')`)
  await choose(label, text, row(key) + ' ')
}
const saveEditor = async () => { await clickText('保存场景'); await wait(`!document.querySelector('[aria-label="场景名称"]')`) }
let documentSequence = 0
const navigate = async (expectedSourcePresent = true) => {
  const previousOrigin = await ev('performance.timeOrigin')
  const url = new URL('#/apitest', APP)
  url.searchParams.set('scenarioUiDocument', suffix + '-' + ++documentSequence)
  const navigation = await send('Page.navigate', { url: url.href })
  if (!navigation.loaderId || navigation.errorText) throw Error('本次导航没有建立新文档：' + JSON.stringify(navigation))
  await wait(`performance.timeOrigin!==${previousOrigin}&&document.readyState!=='loading'`)
  await wait(`document.querySelector('[data-testid="scenario-create"]')`)
  const paths = ['/api/apitest/cases', '/api/apitest/case-groups', '/api/apitest/envs', '/api/apitest/scenarios']
  const until = Date.now() + 15000
  let loaded
  do {
    loaded = paths.map(path => network.findLast(entry => entry.loaderId === navigation.loaderId && entry.method === 'GET' && new URL(entry.url).pathname === path && entry.loaded && entry.status === 200))
    if (loaded.every(Boolean)) break
    await pause(40)
  } while (Date.now() < until)
  if (!loaded.every(Boolean)) throw Error('新文档的场景依赖读取未完整到达：' + JSON.stringify(paths.filter((_, index) => !loaded[index])))
  const result = await send('Network.getResponseBody', { requestId: loaded[0].requestId })
  const cases = JSON.parse(result.base64Encoded ? Buffer.from(result.body, 'base64').toString('utf8') : result.body)
  if (!Array.isArray(cases) || cases.some(item => item.id === source.id) !== expectedSourcePresent) throw Error('新文档读取的公共用例状态与本轮造景不符')
  if (expectedSourcePresent && cases.find(item => item.id === source.id).asserts !== source.asserts) throw Error('新文档尚未读到本轮公共用例的最新断言')
  await ev('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
  actions.push({ action: 'newDocumentLoaded', url: url.href, loaderId: navigation.loaderId, timeOrigin: await ev('performance.timeOrigin'), caseRequestId: loaded[0].requestId, sourcePresent: expectedSourcePresent })
}
const openScene = async name => { await click(`button[aria-label=${quote('编辑场景 ' + name)}]`); await wait(`document.querySelector('[aria-label="场景名称"]')`) }
const sourceAssertion = JSON.stringify([{ path: 'data.value', op: 'equals', expect: 'original' }])
let environment, group, source, scene, duplicate, failure = null, sourceDeleted = false
try {
  await send('Page.enable')
  await send('Network.enable')
  await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
  await send('Page.bringToFront')
  environment = await api('/envs', 'POST', { name: '场景副本环境-' + suffix })
  group = await api('/case-groups', 'POST', { name: '场景副本分组-' + suffix, envId: environment.id })
  source = await api('/cases', 'POST', { name: '场景副本源-' + suffix, method: 'POST', url: 'https://example.invalid/never-send', headers: '{}', body: '{"id":12345678901234567890123456789012345678}', note: '仅临时浏览器CRUD，不发送', expectStatus: '200', expectCode: '0', timeoutMs: 10000, insecure: false, enabled: true, groupId: group.id, asserts: sourceAssertion, options: { bodyType: 'JSON', params: [], auth: { type: 'NONE' }, extractors: [{ name: 'value', source: 'JSON', path: 'data.value', required: true, secret: false }] } })
  const sceneName = '场景独立断言-' + suffix
  await navigate()
  await click('[data-testid="scenario-create"]')
  await fill('[aria-label="场景名称"]', sceneName)
  await choose('添加场景用例分组', `${group.name}（1）`)
  for (let i = 0; i < 2; i++) { await choose('添加场景用例', source.name); await clickText('添加步骤'); await wait(`document.querySelectorAll('div[data-testid^="scenario-step-"]').length===${i + 1}`) }
  const [firstKey, secondKey] = await order()
  check('同一公共用例添加两次生成不同步骤身份', firstKey && secondKey && firstKey !== secondKey, { firstKey, secondKey })
  check('新副本固定添加时分组环境', await ev(`[...document.querySelectorAll('select[aria-label^="步骤环境"]')].every(e=>e.value===${quote(String(environment.id))})`))
  await openAssertions(firstKey)
  await fill(`${row(firstKey)} input[aria-label="断言期望 1"]`, 'scene-one')
  await fill(`${row(firstKey)} input[aria-label$="期望 HTTP 状态码"]`, '201')
  await fill(`${row(firstKey)} input[aria-label$="期望业务码"]`, '17')
  await openAssertions(secondKey)
  check('修改第一步断言不串改第二步', await ev(`document.querySelector(${quote(row(secondKey) + ' input[aria-label="断言期望 1"]')}).value==='original'`))
  await markCleanup(firstKey)
  await wait(`document.querySelector('input[aria-label="步骤名称 2"]').closest('div[data-testid^="scenario-step-"]').getAttribute('data-testid')===${quote('scenario-step-' + firstKey)}`)
  check('清理默认下沉末尾', JSON.stringify(await order()) === JSON.stringify([secondKey, firstKey]))
  await changeCleanupPosition(firstKey, '原位执行（不下沉）')
  await wait(`JSON.stringify([...document.querySelectorAll('div[data-testid^="scenario-step-"]')].map(e=>e.getAttribute('data-testid').slice('scenario-step-'.length)))===${quote(JSON.stringify([firstKey, secondKey]))}`)
  check('改为原位后恢复草稿原顺序', JSON.stringify(await order()) === JSON.stringify([firstKey, secondKey]))
  const appearance = await ev(`(()=>{const element=document.querySelector(${quote(row(firstKey))}).querySelector('[role="checkbox"][data-state="checked"]'),face=element.querySelector('[data-slot="checkbox-face"]'),mark=element.querySelector('[data-check-mark="checked"]');return {background:getComputedStyle(element).backgroundColor,face:getComputedStyle(face).backgroundColor,mark:getComputedStyle(mark).color,checked:element.getAttribute('data-state')}})()`)
  check('清理选择沿用透明底板与蓝色勾号', appearance.background === 'rgba(0, 0, 0, 0)' && appearance.face === 'rgba(0, 0, 0, 0)' && appearance.mark === 'rgb(41, 151, 255)', appearance)
  await screenshot('01-private-assertions-in-place')
  await saveEditor()
  scene = (await api('/scenarios')).find(item => item.name === sceneName)
  check('真实API保存两个完整独立模板', scene?.steps.length === 2 && scene.steps.every(step => step.caseSnapshot?.body === source.body && step.envId === environment.id), scene?.steps)
  check('真实保存仅第一步断言和期望更改', scene.steps[0].caseSnapshot.asserts.includes('scene-one') && scene.steps[0].caseSnapshot.expectStatus === '201' && scene.steps[0].caseSnapshot.expectCode === '17' && scene.steps[1].caseSnapshot.asserts === sourceAssertion)
  check('原位清理标记与位置持久化', scene.steps[0].key === firstKey && scene.steps[0].cleanup && scene.steps[0].cleanupAtEnd === false)
  check('场景保存没有修改公共源', (await api('/cases/' + source.id)).asserts === sourceAssertion)
  source = await api('/cases/' + source.id, 'PUT', { ...source, asserts: JSON.stringify([{ path: 'data.value', op: 'equals', expect: 'source-changed' }]) })
  await navigate()
  await openScene(sceneName)
  await openAssertions(firstKey)
  await openAssertions(secondKey)
  check('源修改且重开页面后第一步保留私有断言', await ev(`document.querySelector(${quote(row(firstKey) + ' input[aria-label="断言期望 1"]')}).value==='scene-one'`))
  check('源修改且重开页面后第二步保留初始断言', await ev(`document.querySelector(${quote(row(secondKey) + ' input[aria-label="断言期望 1"]')}).value==='original'`))
  await clickText('取消')
  await wait(`!document.querySelector('[aria-label="场景名称"]')`)
  await click(`button[aria-label=${quote('复制场景 ' + sceneName)}]`)
  await wait(`document.querySelector('button[aria-label=${quote('编辑场景 ' + sceneName + ' 副本')} ]')`)
  duplicate = (await api('/scenarios')).find(item => item.name === sceneName + ' 副本')
  check('复制场景保留私有模板但重建步骤身份', duplicate?.steps[0].caseSnapshot.asserts === scene.steps[0].caseSnapshot.asserts && duplicate.steps[0].key !== firstKey)
  await api('/cases/' + source.id, 'DELETE')
  sourceDeleted = true
  await navigate(false)
  await openScene(sceneName)
  await openAssertions(firstKey)
  check('来源已删除仍明确显示并加载已存副本', await ev(`document.querySelector(${quote(row(firstKey))}).textContent.includes('已删除')&&document.querySelector(${quote(row(firstKey) + ' input[aria-label="断言期望 1"]')}).value==='scene-one'`))
  await fill(`${row(firstKey)} input[aria-label="断言期望 1"]`, 'scene-after-source-delete')
  await changeCleanupPosition(firstKey, '末尾兜底（默认）')
  await wait(`JSON.stringify([...document.querySelectorAll('div[data-testid^="scenario-step-"]')].map(e=>e.getAttribute('data-testid').slice('scenario-step-'.length)))===${quote(JSON.stringify([secondKey, firstKey]))}`)
  check('原位改回兜底仅改变顺序并保留副本编辑', JSON.stringify(await order()) === JSON.stringify([secondKey, firstKey]) && await ev(`document.querySelector(${quote(row(firstKey) + ' input[aria-label="断言期望 1"]')}).value==='scene-after-source-delete'`))
  await screenshot('02-source-deleted-at-end')
  await saveEditor()
  const updated = (await api('/scenarios')).find(item => item.id === scene.id)
  check('无源仍可真实保存，末尾位置与独立断言一致', updated.steps[1].key === firstKey && updated.steps[1].cleanupAtEnd === true && updated.steps[1].caseSnapshot.asserts.includes('scene-after-source-delete'))
  check('修改原场景未回写复制场景', (await api('/scenarios')).find(item => item.id === duplicate.id).steps[0].caseSnapshot.asserts.includes('scene-one'))
  check('保存副本没有重建公共源', !(await api('/cases')).some(item => item.id === source.id))
  await openScene(sceneName)
  await openAssertions(firstKey)
  check('最后重开仍保留删除来源后的副本断言', await ev(`document.querySelector(${quote(row(firstKey) + ' input[aria-label="断言期望 1"]')}).value==='scene-after-source-delete'`))
  await screenshot('03-persisted-reopened')
  await clickText('取消')
  check('未替换浏览器fetch且仅同源平台请求', forbidden.length === 0, forbidden)
  check('全程未触发业务发送或批次运行', !network.some(item => item.method === 'POST' && /\/(?:run|requests|send)$/.test(new URL(item.url).pathname)))
} catch (error) {
  failure = error.stack || String(error)
  checks.push({ name: '完整场景副本专项执行', passed: false, evidence: failure })
  console.error(failure)
  try { await screenshot('failure') } catch (screenshotError) { cleanupErrors.push(String(screenshotError)) }
} finally {
  for (const item of [duplicate, scene]) if (item) try { await api('/scenarios/' + item.id, 'DELETE', undefined, true) } catch (error) { cleanupErrors.push(String(error)) }
  if (source && !sourceDeleted) try { await api('/cases/' + source.id, 'DELETE', undefined, true) } catch (error) { cleanupErrors.push(String(error)) }
  if (group) try { await api('/case-groups/' + group.id, 'DELETE', undefined, true) } catch (error) { cleanupErrors.push(String(error)) }
  if (environment) try { await api('/envs/' + environment.id, 'DELETE', undefined, true) } catch (error) { cleanupErrors.push(String(error)) }
  try { await fetch(CDP + '/json/close/' + target.id, { signal: AbortSignal.timeout(20000) }) } catch (error) { cleanupErrors.push(String(error)) }
  ws.close()
  const passed = checks.every(check => check.passed) && cleanupErrors.length === 0 && forbidden.length === 0
  await writeFile(join(OUTPUT, 'summary.json'), JSON.stringify({ passed, application: APP, version: meta.version, cdp: CDP, fetchMocked: false, businessRequestsSent: 0, phoneOperations: 0, checks, failure, cleanupErrors, forbidden }, null, 2))
  await writeFile(join(OUTPUT, 'actions.json'), JSON.stringify(actions, null, 2))
  await writeFile(join(OUTPUT, 'network.json'), JSON.stringify(network, null, 2))
  console.log(`场景副本界面专项：${checks.filter(check => check.passed).length}/${checks.length}；证据 ${OUTPUT}`)
  process.exitCode = passed ? 0 : 1
}
