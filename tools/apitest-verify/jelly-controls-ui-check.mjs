import { requiredUiUrl } from './isolated-ui.mjs'
// Unified dropdowns, damped jelly, and crisp moving labels. Synthetic APIs, no ADB/database.
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const HERE = dirname(fileURLToPath(import.meta.url)), APP = requiredUiUrl('SP_APP_URL'), CDP = requiredUiUrl('SP_CDP'), OUT = process.env.SP_OUTPUT_DIR
for (const raw of [APP, CDP]) { const u = new URL(raw); if (u.hostname !== '127.0.0.1' || u.protocol !== 'http:' || ['18790', '9222', '9223'].includes(u.port)) throw Error('需要独立本机端口') }
await mkdir(OUT, { recursive: true })
const target = await (await fetch(CDP + '/json/new?about:blank', { method: 'PUT' })).json(), ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
let sequence = 0, injection
const pending = new Map(), checks = [], errors = [], blocked = [], observations = {}
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error('CDP deadline ' + method)) }, 15000)
  pending.set(id, m => { clearTimeout(timer); m.error ? reject(Error(JSON.stringify(m.error))) : resolve(m.result) }); ws.send(JSON.stringify({ id, method, params }))
})
const ev = async expression => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails)); return r.result.value }
ws.addEventListener('message', event => {
  const m = JSON.parse(event.data); pending.get(m.id)?.(m); pending.delete(m.id)
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text)
  if (m.method === 'Fetch.requestPaused') {
    const { requestId, request } = m.params, u = new URL(request.url)
    if (u.origin === new URL(APP).origin && u.pathname === '/api/appearance/background') {
      void (async () => { const r = await ev(`appearanceFixture.imageResponse(${JSON.stringify(u.searchParams.get('sha256'))})`); await send('Fetch.fulfillRequest', { requestId, responseCode: r.status, responseHeaders: [{ name: 'Content-Type', value: r.contentType }], body: r.base64 }) })().catch(e => errors.push(e.message)); return
    }
    const safe = u.origin === new URL(APP).origin && !u.pathname.startsWith('/api/')
    if (!safe) blocked.push(u.origin + u.pathname)
    void send(safe ? 'Fetch.continueRequest' : 'Fetch.failRequest', safe ? { requestId } : { requestId, errorReason: 'BlockedByClient' }).catch(e => errors.push(e.message))
  }
})
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const wait = async expression => { const end = Date.now() + 15000; while (Date.now() < end) { try { if (await ev(`Boolean(${expression})`)) return } catch (e) { if (!/context|navigat/i.test(e.message)) throw e } await sleep(60) } throw Error('UI deadline ' + expression) }
const check = async (name, expression, detail) => { const passed = typeof expression === 'string' ? !!await ev(expression) : !!expression; checks.push({ name, passed, detail }); console.log((passed ? 'PASS ' : 'FAIL ') + name) }
const point = expression => ev(`(()=>{const e=${expression},r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`)
const move = async p => send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p })
const clickAt = async p => { await move(p); await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...p }); await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, ...p }) }
const key = async (name, code) => { for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code }) }
const shot = async name => { const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); await writeFile(join(OUT, name + '.png'), Buffer.from(r.data, 'base64')) }
const nav = `[...document.querySelectorAll('[data-slot="sidebar-menu-button"]')].find(e=>e.textContent.includes('实时性能'))`
const history = `[...document.querySelectorAll('[data-slot="dialog-content"]')].find(e=>e.textContent.includes('接口历史检索与证据'))`
const trigger = label => `document.querySelector('button[aria-label=${JSON.stringify(label)}]')`
const sample = async (name, expression, action) => {
  await move({ x: 1437, y: 3 }); await sleep(1750)
  await ev(`(()=>{const e=${expression};window.__jellyNode=e;const label=[...e.querySelectorAll('span')].find(x=>x.textContent.trim().length>2)||e;window.__jellyLabel=label;const r=e.getBoundingClientRect(),l=label.getBoundingClientRect();window.__jellyBase={x:r.x,y:r.y,w:r.width,h:r.height,lx:l.x,ly:l.y,lw:l.width,lh:l.height};window.__jellyFrames=[];const start=performance.now();window.__jellyRecording=new Promise(resolve=>{const tick=now=>{const r=e.getBoundingClientRect(),l=label.getBoundingClientRect(),s=getComputedStyle(e),p=getComputedStyle(e,'::after'),matrix=p.transform==='none'?null:new DOMMatrixReadOnly(p.transform);__jellyFrames.push({t:now-start,x:r.x,y:r.y,w:r.width,h:r.height,lx:l.x,ly:l.y,lw:l.width,lh:l.height,font:getComputedStyle(label).fontSize,filter:s.filter,scale:s.scale,transform:s.transform,sx:matrix?.a??1,sy:matrix?.d??1});if(now-start<1800)requestAnimationFrame(tick);else resolve(true)};requestAnimationFrame(tick)})})()`)
  await action(await point(expression)); await ev('__jellyRecording')
  const r = await ev('({base:__jellyBase,frames:__jellyFrames})'); observations[name] = r
  const deltas = r.frames.map(f => f.y - r.base.y), amplitudes = []
  const start = r.frames.findIndex(f => Math.abs(f.sy - 1) > .003)
  for (let i = Math.max(1, start + 1); i < r.frames.length - 1; i++) {
    const a = r.frames[i - 1].sy, b = r.frames[i].sy, c = r.frames[i + 1].sy
    if (b > a && b >= c && Math.abs(b - 1.06) > .001) amplitudes.push(Math.abs(b - 1.06))
  }
  await check(name + ' 文字与玻璃同向位移且字形尺寸不变', r.frames.some(f => Math.abs(f.ly - r.base.ly) >= .5) && r.frames.every(f => Math.abs((f.ly - r.base.ly) - (f.y - r.base.y)) < .06 && Math.abs(f.lw - r.base.lw) < .06 && Math.abs(f.lh - r.base.lh) < .06 && f.filter === 'none' && f.scale === 'none' && f.transform === 'none'), { min: Math.min(...deltas), max: Math.max(...deltas) })
  await check(name + ' 文字位移对齐物理像素', deltas.every(y => Math.abs(y * 2 - Math.round(y * 2)) < .08))
  await check(name + ' 玻璃有2至4次逐次衰减回弹', amplitudes.length >= 2 && amplitudes.length <= 4 && amplitudes.slice(1).every((n, i) => n < amplitudes[i] * .8), amplitudes)
  await check(name + ' 回弹后回到原位且没有放大字体', Math.abs(deltas.at(-1)) < .05 && r.frames.at(-1).font === r.frames[0].font)
  await shot(name)
}
try {
  const require = createRequire(new URL('../../frontend/package.json', import.meta.url)), ts = require('typescript')
  const source = await readFile(join(HERE, '../../frontend/src/lib/jelly-motion.ts'), 'utf8')
  const model = await import('data:text/javascript;base64,' + Buffer.from(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText).toString('base64'))
  const integrate = hz => { let v = 0, speed = -85; const path = []; for (let i = 0; i < hz * 1.5; i++) { const n = model.jellyStep(v, speed, 0, 1 / hz); v = n.value; speed = n.velocity; path.push(v) } return { value: v, speed, path } }
  const slow = integrate(60), fast = integrate(120)
  await check('60与120Hz解析弹簧同一时刻位置速度一致', Math.abs(slow.value - fast.value) < 1e-8 && Math.abs(slow.speed - fast.speed) < 1e-8)
  await check('整物理像素取整不改变字号或缩放', model.crispOffset(.74, 2) === .5 && model.crispOffset(-.74, 2) === -.5 && model.crispOffset(1.4, 1) === 1)
  await send('Page.enable'); await send('Page.bringToFront'); await send('Runtime.enable'); await send('Network.enable'); await send('Network.setCacheDisabled', { cacheDisabled: true }); await send('Emulation.setFocusEmulationEnabled', { enabled: true }); await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 2, mobile: false }); await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
  const fixture = await readFile(join(HERE, 'flicker-fixture.js'), 'utf8')
  const extra = String.raw`(()=>{const base=window.fetch;appearanceFixture.historyQueries=[];window.fetch=async(input,init)=>{const u=new URL(typeof input==='string'?input:input.url,location.href),p=u.pathname;if((init?.method||'GET')==='GET'&&p==='/api/monitor')return new Response(JSON.stringify({status:'IDLE',sampleIntervalMs:250,recordSampleCount:0,liveSampling:null}),{headers:{'Content-Type':'application/json'}});if((init?.method||'GET')==='GET'&&p==='/api/apitest/history'){appearanceFixture.historyQueries.push(Object.fromEntries(u.searchParams));return new Response(JSON.stringify({items:[],nextBeforeId:null}),{headers:{'Content-Type':'application/json'}})}if((init?.method||'GET')==='GET'&&['/api/apitest/report-policy','/api/apitest/baselines'].includes(p))return new Response(JSON.stringify(p.endsWith('baselines')?[]:{paths:[]}),{headers:{'Content-Type':'application/json'}});return base(input,init)}})()`
  injection = (await send('Page.addScriptToEvaluateOnNewDocument', { source: fixture + '\n;' + extra })).identifier
  await send('Page.navigate', { url: APP + '#/apitest' }); await wait(`window.appearanceFixture?.synthetic&&document.querySelector('[aria-label="用例管理"]')`); await ev('appearanceFixture.seedVisualImage()'); await send('Page.reload'); await wait(`document.documentElement?.dataset.customBackground==='true'&&document.querySelector('[aria-label="用例管理"]')`)
  await sample('navigation', nav, move)
  // 点击不会发业务请求的外观入口，验证普通Button而非仅有data-liquid-option的列表。
  const ordinary = `document.querySelector('button[aria-label="外观设置"]')`
  await sample('ordinary-button', ordinary, move)
  await ev(`[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='历史检索与对比').click()`); await wait(history)
  await check('历史四个原生筛选全部改用共用圆角触发器', ['历史判定', '历史环境', '历史范围', '历史方法'].every(label => label) && await ev(`['历史判定','历史环境','历史范围','历史方法'].every(label=>{const e=document.querySelector('button[aria-label="'+label+'"]');return e?.dataset.slot==='select-trigger'&&parseFloat(getComputedStyle(e).borderRadius)>=12})`))
  await move({x:1437,y:3}); await sleep(1750)
  const panelPoint = await point(history + '.querySelector(\'[data-slot=dialog-title]\')'), old = await ev(`(()=>{const e=${history},r=e.getBoundingClientRect();return{x:r.x,y:r.y}})()`)
  await ev(`window.__largeFrames=[];window.__largeRecording=new Promise(resolve=>{const e=${history},start=performance.now();const tick=now=>{const r=e.getBoundingClientRect();__largeFrames.push({t:now-start,y:r.y,x:r.x,filter:getComputedStyle(e).filter,scale:getComputedStyle(e).scale,marker:e.dataset.liquidMotion,jelly:e.style.getPropertyValue('--jelly-y'),translate:getComputedStyle(e).translate});if(now-start<1750)requestAnimationFrame(tick);else resolve(true)};requestAnimationFrame(tick)});true`)
  await clickAt(panelPoint); observations.largeHit=await ev(`({point:${JSON.stringify(panelPoint)},hit:document.elementFromPoint(${panelPoint.x},${panelPoint.y})?.outerHTML.slice(0,700)})`); await ev('__largeRecording'); const large = await ev('__largeFrames'); observations.large = large
  await check('显式点击大窗口轻微回弹且不缩放或滤镜化文字', large.some(f => Math.abs(f.y - old.y) >= .5) && large.every(f => Math.abs(f.y - old.y) <= 2 && f.filter === 'none' && f.scale === 'none') && Math.abs(large.at(-1).y - old.y) < .06)
  await clickAt(await point(trigger('历史判定'))); await wait(`document.querySelector('[data-slot="select-content"]')`)
  // 新挂载菜单经IntersectionObserver及Image.decode后才绑定真实材质；DOM存在不等于解码完成。
  await wait(`document.querySelector('[data-slot="select-content"]').style.getPropertyValue('--liquid-refraction').includes('#')`)
  await check('下拉窗口以独立固定底图层折射并模糊，圆角和前景清晰', `(()=>{const e=document.querySelector('[data-slot="select-content"]'),s=getComputedStyle(e),a=getComputedStyle(e,'::after'),id=e.style.getPropertyValue('--liquid-refraction').match(/#([^"\\)]+)/)?.[1];return parseFloat(s.borderRadius)>=16&&e.dataset.liquidScene==='true'&&s.backdropFilter==='none'&&s.filter==='none'&&a.backdropFilter==='none'&&!['none','normal'].includes(a.content)&&!!id&&a.filter.includes(id)&&a.filter.includes('blur(')})()`)
  const pass = `[...document.querySelectorAll('[role="option"]')].find(e=>e.textContent.trim()==='PASS')`
  await sample('dropdown-option', pass, move)
  await clickAt(await point(pass)); await wait(`!document.querySelector('[data-slot="select-content"]')`)
  await check('选择PASS经真实select change回写但不自动查询', `document.querySelector('select[aria-label="历史判定"]').value==='PASS'&&document.querySelector('button[aria-label="历史判定"]').textContent.includes('PASS')&&appearanceFixture.historyQueries.length===1`)
  await ev(`[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='查询历史').click()`); await wait('appearanceFixture.historyQueries.length===2')
  await check('查询发送选择值，业务筛选语义不变', `appearanceFixture.historyQueries.at(-1).verdict==='PASS'`)
  await clickAt(await point(trigger('历史判定'))); await wait(`document.querySelector('[role="option"]')`)
  await clickAt(await point(`[...document.querySelectorAll('[role="option"]')].find(e=>e.textContent.trim()==='全部结果')`)); await wait(`!document.querySelector('[data-slot="select-content"]')`)
  await check('空字符串选项可选回且不触发发送', `document.querySelector('select[aria-label="历史判定"]').value===''&&document.querySelector('button[aria-label="历史判定"]').textContent.includes('全部结果')&&appearanceFixture.historyQueries.length===2`)
  await clickAt(await point(trigger('历史方法'))); await wait(`document.querySelector('[role="option"]')`); await wait(`document.activeElement?.matches('[role="option"]')`); await key('ArrowDown', 40); await wait(`document.activeElement?.textContent.trim()==='GET'`); await key('Enter', 13); await wait(`!document.querySelector('[data-slot="select-content"]')`)
  await check('键盘选项仍通过原change处理，未造成意外查询', `document.querySelector('select[aria-label="历史方法"]').value!==''&&appearanceFixture.historyQueries.length===2`)
  await clickAt(await point(trigger('历史方法'))); await wait(`document.querySelector('[role="option"]')`); const method = await ev(`document.querySelector('select[aria-label="历史方法"]').value`); await key('Escape', 27); await wait(`!document.querySelector('[data-slot="select-content"]')`)
  await check('Esc关闭不改选择且焦点返回触发器', `document.querySelector('select[aria-label="历史方法"]').value===${JSON.stringify(method)}&&document.activeElement===document.querySelector('button[aria-label="历史方法"]')`)
  await shot('history-unified-select')
  await move({ x: 1437, y: 3 }); await sleep(1750)
  await check('移出后动态层全部释放', `!document.querySelector('[data-liquid-follow],[data-liquid-option-motion]')`)
  await key('Escape',27);await wait(`!${history}`)
  await ev(`location.hash='#/monitor'`);await wait(`document.querySelector('button#monitor-interval')&&!document.querySelector('button#monitor-interval').disabled`)
  await clickAt(await point(`document.querySelector('button#monitor-interval')`));await wait(`document.querySelector('[data-native-select-menu]')`)
  await ev(`location.hash='#/apitest'`);await wait(`document.querySelector('[data-testid=quick-open]')&&!document.querySelector('[data-native-select-menu]')`)
  await check('切换常驻页面会关闭下拉Portal并保持原选值',`document.querySelector('select[data-testid=monitor-interval]').value==='250'&&!document.querySelector('[data-native-select-menu]')`)
  await move({x:1437,y:3});await wait(`!document.querySelector('[data-liquid-follow],[data-liquid-option-motion]')`)
  await wait(`!document.querySelector('[hidden] [data-liquid-option-glass]')`);await check('隐藏页回收材质，可见选项保持常态玻璃',`!document.querySelector('[hidden] [data-liquid-option-glass]')&&!document.querySelector('[data-liquid-option-motion]')&&[...document.querySelectorAll('svg defs filter')].every(f=>[...document.querySelectorAll('[data-slot=card],[data-slot=dialog-content],[data-slot=select-content],[data-slot=sheet-content],.glass-card,.glass-panel,[role=listbox],[data-liquid-option-glass]')].some(e=>e.style.getPropertyValue('--liquid-refraction').includes('#'+f.id)))`)
  await ev(`document.documentElement.dataset.reducedEffects='true'`); await move(await point(nav)); await sleep(80)
  await check('减少特效关闭文字和底板回弹', `!document.querySelector('[data-liquid-follow],[data-liquid-option-motion]')`)
  await check('全程没有漏网业务请求或运行时异常', `appearanceFixture.unexpected.length===0&&${blocked.length}===0&&${errors.length}===0`)
} catch (e) { checks.push({ name: 'fatal', passed: false, error: e.stack }); console.error(e.stack) } finally {
  await writeFile(join(OUT, 'summary.json'), JSON.stringify({ checks, observations, blocked, errors }, null, 2))
  if (injection) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: injection }).catch(() => {})
  ws.close(); await fetch(CDP + '/json/close/' + target.id).catch(() => {})
}
console.log(checks.filter(c => c.passed).length + '/' + checks.length + ' jelly checks passed')
if (checks.some(c => !c.passed)) process.exitCode = 1
