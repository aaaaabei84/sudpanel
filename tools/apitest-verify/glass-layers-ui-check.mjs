import { requiredUiUrl } from './isolated-ui.mjs'
// 分层玻璃契约回归；真实浏览器 + 全 mock。仅连接调用方独立 HTTP/CDP，不启动 Java/ADB。
// SP_PLATFORM_UI_CHECK_SCRIPT="$PWD/tools/apitest-verify/glass-layers-ui-check.mjs" \
// SP_PLATFORM_UI_PORT=18937 SP_PLATFORM_UI_CDP_PORT=9367 bash tools/apitest-verify/run-platform-ui.sh
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const APP = (requiredUiUrl('SP_APP_URL')).replace(/\/?$/, '/')
const CDP = (requiredUiUrl('SP_CDP')).replace(/\/$/, '')
const OUTPUT = process.env.SP_OUTPUT_DIR || '/tmp/sudpanel-glass-layers-ui'
for (const raw of [APP, CDP]) {
  const u = new URL(raw)
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || !u.port || ['18790', '9222', '9223'].includes(u.port)) throw Error('必须使用独立回环 HTTP/CDP 端口')
}
if (new URL(APP).port === new URL(CDP).port) throw Error('HTTP/CDP 端口不能相同')
await mkdir(OUTPUT, { recursive: true })
const fixture = await readFile(join(HERE, 'flicker-fixture.js'), 'utf8')
const target = await (await fetch(CDP + '/json/new?about:blank', { method: 'PUT' })).json()
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
let sequence = 0
const pending = new Map(), checks = [], observations = [], exceptions = [], blocked = [], failedResources = [], loadedResources = [], nativeDialogs = []
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error('CDP deadline: ' + method)) }, 15000)
  pending.set(id, result => { clearTimeout(timer); result.error ? reject(Error(JSON.stringify(result.error))) : resolve(result.result) })
  ws.send(JSON.stringify({ id, method, params }))
})
const ev = async expression => {
  let r
  try { r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }) } catch (e) { throw Error(e.message + '; expression=' + expression.slice(0, 200)) }
  if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails))
  return r.result.value
}
ws.addEventListener('message', event => {
  const m = JSON.parse(event.data)
  if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails)
  if (m.method === 'Page.javascriptDialogOpening') {
    nativeDialogs.push({ type: m.params.type, message: m.params.message })
    // 本测试主动重载含纯夹具草稿的页面，接受原生离页确认；alert/confirm 等仍记为异常。
    if (m.params.type === 'beforeunload') void send('Page.handleJavaScriptDialog', { accept: true }).catch(e => exceptions.push({ text: e.message }))
    else exceptions.push({ text: 'Unexpected native dialog', detail: m.params })
  }
  if (m.method === 'Network.responseReceived') {
    const { response, type } = m.params, u = new URL(response.url)
    if (/^https?:$/.test(u.protocol) && !u.pathname.startsWith('/api/')) loadedResources.push({ url: response.url, type, status: response.status, cached: response.fromDiskCache || response.fromServiceWorker || false })
  }
  if (m.method === 'Network.loadingFailed' && !m.params.canceled) failedResources.push(m.params)
  if (m.method === 'Fetch.requestPaused') {
    const { requestId, request } = m.params, u = new URL(request.url)
    // CSS background 图片不是 fetch；仅允许既有夹具生成的本机测试图片在 CDP 层响应。
    if (u.origin === new URL(APP).origin && u.pathname === '/api/appearance/background' && request.method === 'GET') {
      void (async () => {
        const r = await ev(`window.appearanceFixture.imageResponse(${JSON.stringify(u.searchParams.get('sha256'))})`)
        await send('Fetch.fulfillRequest', { requestId, responseCode: r.status, responseHeaders: [{ name: 'Content-Type', value: r.contentType }, { name: 'Cache-Control', value: 'no-store' }], body: r.base64 })
      })().catch(e => exceptions.push({ text: e.message }))
      return
    }
    const allow = u.origin === new URL(APP).origin && !u.pathname.startsWith('/api/')
    if (!allow) blocked.push({ path: u.origin + u.pathname, method: request.method })
    void send(allow ? 'Fetch.continueRequest' : 'Fetch.failRequest', allow ? { requestId } : { requestId, errorReason: 'BlockedByClient' }).catch(e => exceptions.push({ text: e.message }))
  }
})
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
// 本专项只核交互/材质契约；不把后台 headless 的 rAF 送帧状态当性能证据。
const frames = () => sleep(70)
const wait = async (expression, timeout = 15000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try { if (await ev(`Boolean(${expression})`)) return } catch (e) { if (!/context|navigat/i.test(e.message)) throw e }
    await sleep(60)
  }
  throw Error('UI deadline: ' + expression + '\n' + await ev('document.body.innerText.slice(-1800)'))
}
const check = async (name, expression, detail) => {
  const passed = typeof expression === 'string' ? !!await ev(expression) : !!expression
  checks.push({ name, passed, ...(detail === undefined ? {} : { detail }) })
  console.log((passed ? 'PASS ' : 'FAIL ') + name)
}
const point = expression => ev(`(()=>{const e=${expression};if(!e)throw Error('Missing click target');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`)
const mouse = (type, p, extra = {}) => send('Input.dispatchMouseEvent', { type, ...p, ...extra })
const click = async expression => {
  await send('Page.bringToFront')
  const p = await point(expression)
  await mouse('mouseMoved', p)
  await mouse('mousePressed', p, { button: 'left', buttons: 1, clickCount: 1 })
  await mouse('mouseReleased', p, { button: 'left', buttons: 0, clickCount: 1 })
  await frames()
}
const key = async (key, code, virtualKey) => {
  await send('Page.bringToFront')
  for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: virtualKey, nativeVirtualKeyCode: virtualKey, ...(key === 'Enter' && type === 'keyDown' ? { text: '\r', unmodifiedText: '\r' } : {}) })
  await frames()
}
const setInput = async (expression, value) => {
  await send('Page.bringToFront')
  await ev(`(()=>{const e=${expression};if(!e||e.disabled)throw Error('Missing/disabled input');const p=e instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(p,'value').set.call(e,${JSON.stringify(String(value))});e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)
  await frames()
}
const reloadFixture = async () => {
  const previous = await ev('window.appearanceFixture?.loadToken')
  await send('Page.reload', { ignoreCache: true })
  await wait(`window.appearanceFixture?.loadToken&&window.appearanceFixture.loadToken!==${JSON.stringify(previous)}&&window.appearanceFixture.reads>0&&document.querySelector('[data-testid="quick-open"] [role="button"]')`)
  await send('Page.bringToFront')
  await wait(`document.visibilityState==='visible'`)
}
const dlg = `document.querySelector('[data-testid="appearance-dialog"][data-state="open"]')`
const appearanceButton = text => `[...${dlg}.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(text)})`
const range = `${dlg}?.querySelector('input[aria-label="面板不透明度"]')`
const controlRange = `${dlg}?.querySelector('input[aria-label="交互控件不透明度"]')`
const openAppearance = async () => {
  await wait(`document.querySelector('button[aria-label="外观设置"]')&&!document.querySelector('button[aria-label="外观设置"]').disabled&&!document.querySelector('[data-slot="dialog-overlay"][data-state="closed"]')`)
  await click(`document.querySelector('button[aria-label="外观设置"]')`)
  await wait(`${range}&&!${dlg}.querySelector('fieldset').disabled`)
}
const saveAppearance = async () => {
  const before = await ev('window.appearanceFixture.puts')
  await click(appearanceButton('保存外观'))
  await wait(`window.appearanceFixture.puts===${before + 1}&&!${dlg}`)
  await wait(`!document.querySelector('[data-slot="dialog-overlay"]')`)
}
// 固定底图宿主为不透明保护底板；透明度核实际film，不能用宿主alpha代替材质alpha。
const styleHelpers = `const alpha=color=>{const c=document.createElement('canvas');c.width=c.height=1;const x=c.getContext('2d');x.clearRect(0,0,1,1);x.fillStyle=color;x.fillRect(0,0,1,1);return x.getImageData(0,0,1,1).data[3]/255};const style=e=>{const s=getComputedStyle(e),a=getComputedStyle(e,'::after'),scene=e.dataset.liquidScene==='true',option=e.dataset.liquidOptionGlass==='true',film=scene?s.getPropertyValue('--glass-material').trim():option?s.getPropertyValue('--control-film').trim():s.backgroundColor,ownRefraction=e.style.getPropertyValue('--liquid-refraction'),id=ownRefraction.match(/#([^"\\)]+)/)?.[1],f=id&&document.getElementById(id);return{slot:e.dataset.slot,bg:s.backgroundColor,hostAlpha:alpha(s.backgroundColor),film,alpha:alpha(film),scene,option,wallpaper:e.dataset.liquidOptionWallpaper==='true',preserve:e.dataset.glassStack==='preserve',optionMotion:e.dataset.liquidOptionMotion,image:s.backgroundImage,sceneImage:s.getPropertyValue('--scene-image').trim(),backdrop:s.backdropFilter,transform:s.transform,shadow:s.boxShadow,filter:s.filter,ownRefraction,filterValid:!!f?.querySelector('feImage')&&!!f?.querySelector('feDisplacementMap'),materialFilter:a.filter,materialBackdrop:a.backdropFilter,materialContent:a.content,materialImage:a.backgroundImage,materialDisplay:a.display,materialOpacity:a.opacity,materialTransform:a.transform,materialShadow:a.boxShadow,willChange:s.willChange}};`
const fixedMaterial = s => { const id = s.ownRefraction.match(/#([^"\)]+)/)?.[1]; return s.scene && !!s.film && s.backdrop === 'none' && s.filter === 'none' && s.materialBackdrop === 'none' && !['none', 'normal'].includes(s.materialContent) && s.materialImage.includes('linear-gradient(') && !!id && s.materialFilter.includes(id) && s.materialFilter.includes('blur(') }
const optionMaterial = s => { const id = s.ownRefraction.match(/#([^"\)]+)/)?.[1]; return s.option && s.hostAlpha === 0 && s.backdrop === 'none' && s.filter === 'none' && s.materialDisplay === 'block' && Number(s.materialOpacity) === 1 && s.materialImage.includes('gradient(') && !!id && s.filterValid && (!s.wallpaper || s.materialBackdrop === 'none' && s.materialFilter.includes(id)) }
const staticEvidence = []
let fatal = null, state = null
try {
  await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable')
  await send('Network.setCacheDisabled', { cacheDisabled: true })
  await send('Fetch.enable', { patterns: [{ urlPattern: 'http://*' }, { urlPattern: 'https://*' }] })
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await send('Page.bringToFront') // 新建 target 默认可能是 hidden；退出动画须在可见文档中完成。
  await send('Page.addScriptToEvaluateOnNewDocument', { source: fixture })
  await send('Page.navigate', { url: APP + '#/apitest' })
  await wait('window.appearanceFixture?.reads>0&&document.documentElement.classList.contains("dark")&&document.querySelector("[data-testid=quick-open]")')
  await check('独立headless测试目标处于前台可见文档', `document.visibilityState==='visible'`)
  if (process.env.SP_GLASS_VISUAL_ONLY !== '1') {
  for (const opacity of [0, 100]) {
    await openAppearance()
    await check('不透明度滑块公开0–100完整范围', `${range}.min==='0'&&${range}.max==='100'`)
    await setInput(range, opacity)
    await check(`${opacity}%真实预览没有夹紧`, `Number(document.documentElement.style.getPropertyValue('--surface-opacity'))===${opacity / 100}`)
    await sleep(220) // 等控件 background-color 120ms 过渡收尾后核最终 alpha。
    await wait(`${dlg}.dataset.liquidScene==='true'&&${dlg}.style.getPropertyValue('--liquid-refraction').includes('#')`)
    const endpointStyles = await ev(`(()=>{${styleHelpers}return{main:style([...document.querySelectorAll('[data-slot="card"]')].find(e=>!e.closest('[data-slot="dialog-content"]')&&e.getAttribute('role')!=='button')),dialog:style(${dlg}),control:style(${appearanceButton('取消')})}})()`)
    await check(`${opacity}%面板/弹窗film无隐含下限，独立0%控件保持透明且材质层有效`, fixedMaterial(endpointStyles.dialog) && endpointStyles.control.alpha === 0 && (opacity === 0 ? endpointStyles.main.alpha === 0 && endpointStyles.dialog.alpha === 0 : endpointStyles.main.alpha === 1 && endpointStyles.dialog.alpha > 0 && endpointStyles.dialog.alpha < 1), endpointStyles)
    await saveAppearance()
    await check(`${opacity}%保存夹具收到原值`, `window.appearanceFixture.submitted.at(-1).settings.surfaceOpacity===${opacity}&&window.appearanceFixture.saved.settings.surfaceOpacity===${opacity}`)
    await openAppearance()
    await check(`${opacity}%关闭后重开保持`, `${range}.value===${JSON.stringify(String(opacity))}`)
    await click(appearanceButton('取消'))
    await wait(`!document.querySelector('[data-slot="dialog-overlay"]')`)
    await reloadFixture()
    await wait(`window.appearanceFixture?.reads>0&&Number(document.documentElement.style.getPropertyValue('--surface-opacity'))===${opacity / 100}&&document.querySelector('[data-testid="quick-open"]')`)
    await check(`${opacity}%整页重载保持`, `window.appearanceFixture.saved.settings.surfaceOpacity===${opacity}`)
  }
  for (const opacity of [0, 100]) {
    await openAppearance()
    await check('交互控件不透明度公开独立0–100完整范围', `${controlRange}.min==='0'&&${controlRange}.max==='100'`)
    await setInput(controlRange, opacity); await sleep(220)
    await wait(`${appearanceButton('取消')}.style.getPropertyValue('--liquid-refraction').includes('#')`)
    const independent = await ev(`(()=>{${styleHelpers}return{surface:Number(document.documentElement.style.getPropertyValue('--surface-opacity')),control:Number(document.documentElement.style.getPropertyValue('--control-opacity')),panel:style(${dlg}),button:style(${appearanceButton('取消')})}})()`)
    await check(`${opacity}%交互控件实际film到达端点且不修改100%面板设置`, independent.surface === 1 && independent.control === opacity / 100 && independent.button.alpha === opacity / 100 && optionMaterial(independent.button) && independent.panel.alpha > 0 && independent.panel.alpha < 1, independent)
    await saveAppearance()
    await check(`${opacity}%独立控件透明度保存原值`, `window.appearanceFixture.submitted.at(-1).settings.controlOpacity===${opacity}&&window.appearanceFixture.saved.settings.controlOpacity===${opacity}`)
  }
  await openAppearance()
  await setInput(range, 70)
  await ev('window.appearanceFixture.external({surfaceOpacity:25});true')
  const cas = await ev('window.appearanceFixture.saved.revision')
  await click(appearanceButton('保存外观'))
  await wait(`${dlg}?.querySelector('[role="alert"]')?.textContent.includes('MOCK_APPEARANCE_CONFLICT')`)
  await check('CAS冲突保留草稿且不覆盖另一个窗口新值', `${range}.value==='70'&&window.appearanceFixture.saved.revision===${cas}&&window.appearanceFixture.saved.settings.surfaceOpacity===25`)
  await click(appearanceButton('重新加载已保存外观'))
  await wait(`${range}.value==='25'`)
  await check('CAS冲突重新读取后应用服务端25%', `Number(document.documentElement.style.getPropertyValue('--surface-opacity'))===.25`)
  await setInput(range, 80); await setInput(controlRange, 0); await saveAppearance()

  await click(`document.querySelector('[aria-label="用例管理"]')`)
  await wait(`document.querySelectorAll('[data-testid^="case-pick-"]').length===180`)
  await wait(`document.querySelector('[role="dialog"] [role="button"][aria-label="环境设置"]')`)
  await click(`document.querySelector('[role="dialog"] [role="button"][aria-label="环境设置"]')`)
  await wait(`document.querySelectorAll('[data-slot="dialog-content"][data-state="open"]').length===2`)
  await sleep(220)
  const overlays = await ev(`(()=>{${styleHelpers}const rules=[...document.styleSheets].flatMap(s=>{try{return[...s.cssRules].filter(r=>r.selectorText?.includes('dialog-overlay')).map(r=>r.cssText)}catch{return[]}});return[...document.querySelectorAll('[data-slot="dialog-overlay"][data-state="open"]')].map(e=>{const d=e.nextElementSibling,r=d?.getBoundingClientRect(),s=d&&getComputedStyle(d);return{...style(e),rootOpacity:document.documentElement.style.getPropertyValue('--surface-opacity'),parent:{tag:e.parentElement.tagName,id:e.parentElement.id},bodyChild:e.parentElement===document.body,hasLater:e.matches('body > [data-slot="dialog-overlay"]:has(~ [data-slot="dialog-overlay"])'),next:d?.getAttribute('data-slot'),nextDialog:{preserve:d?.dataset.glassStack==='preserve',open:d?.dataset.state==='open',display:s?.display,visibility:s?.visibility,width:r?.width,height:r?.height},background:getComputedStyle(e).background,outerHTML:e.outerHTML.slice(0,200),rules}})})()`)
  const preservedOverlay = overlays.findIndex(e => e.nextDialog.preserve && e.nextDialog.open)
  const shadedOverlay = preservedOverlay >= 0 ? preservedOverlay : overlays.length - 1
  await check('两个真实Dialog保留一层遮罩，preserve父窗及其底色保持，所有遮罩无blur', overlays.length === 2 && overlays.every((e, i) => e.bodyChild && e.backdrop === 'none' && (i === shadedOverlay ? e.alpha > .001 : e.alpha === 0) && e.next === 'dialog-content' && e.nextDialog.open && e.nextDialog.display !== 'none' && e.nextDialog.visibility !== 'hidden' && e.nextDialog.width > 0 && e.nextDialog.height > 0) && overlays.filter(e => e.alpha > .001).length === 1, { overlays, preservedOverlay, shadedOverlay })
  await key('Escape', 'Escape', 27)
  await wait(`document.querySelectorAll('[data-slot="dialog-content"][data-state="open"]').length===1&&!document.querySelector('[data-slot="dialog-overlay"][data-state="closed"]')`)
  await click(`document.querySelector('[data-testid="case-pick-1"]')`)
  await wait(`document.querySelector('[data-testid="case-batch-move"]')`)
  await click(`document.querySelector('[data-testid="case-batch-move"]')`)
  await wait(`document.querySelector('[data-testid="case-move-target"]')`)
  await wait(`document.querySelector('[data-testid="case-manager-dialog"]').style.getPropertyValue('--liquid-refraction').includes('#')`)
  const visibleDialog = await ev(`(()=>{${styleHelpers}return style(document.querySelector('[data-testid="case-manager-dialog"]'))})()`)
  await click(`document.querySelector('[data-testid="case-move-target"]')`)
  await wait(`document.querySelector('[data-slot="select-content"] [data-slot="select-item"]')`)
  await wait(`document.querySelector('[data-slot="select-content"]').style.getPropertyValue('--liquid-refraction').includes('#')&&document.querySelector('[data-testid="case-move-target"]').style.getPropertyValue('--liquid-refraction').includes('#')&&document.querySelector('[data-slot="select-content"]').getAnimations().every(a=>!a.pending&&a.playState!=='running')`)
  const layers = await ev(`(()=>{${styleHelpers}const main=[...document.querySelectorAll('[data-slot="card"]')].find(e=>!e.closest('[data-slot="dialog-content"]')&&e.getAttribute('role')!=='button');return{main:style(main),dialog:style(document.querySelector('[data-testid="case-manager-dialog"]')),menu:style(document.querySelector('[data-slot="select-content"]')),trigger:style(document.querySelector('[data-testid="case-move-target"]')),arrows:[...document.querySelectorAll('[data-slot="select-scroll-up-button"],[data-slot="select-scroll-down-button"]')].map(style)}})()`)
  await check('真实菜单film比前景Dialog透明、Dialog比主Card透明，保留父窗film且独立折射根底图', layers.menu.alpha < visibleDialog.alpha && visibleDialog.alpha < layers.main.alpha && (layers.dialog.preserve ? layers.dialog.alpha === visibleDialog.alpha : layers.dialog.alpha < visibleDialog.alpha) && layers.main.alpha < 1 && fixedMaterial(layers.menu) && fixedMaterial(layers.dialog), { ...layers, visibleDialog })
  await check('SelectTrigger保持独立透明果冻材质，菜单滚动箭头无透明长条', layers.trigger.alpha === 0 && layers.trigger.alpha < layers.menu.alpha && optionMaterial(layers.trigger) && layers.arrows.every(e => e.alpha === 0), { trigger: layers.trigger, arrows: layers.arrows })
  await key('ArrowDown', 'ArrowDown', 40); await key('Enter', 'Enter', 13)
  await wait(`!document.querySelector('[data-slot="select-content"][data-state="open"]')`)
  await sleep(250)
  const closedMenu = await ev(`(()=>{const e=document.querySelector('[data-slot="select-content"]');if(!e)return{removed:true};const s=getComputedStyle(e);return{removed:false,state:e.dataset.state,opacity:s.opacity,display:s.display,visibility:document.visibilityState,animationName:s.animationName,animationDuration:s.animationDuration,animations:e.getAnimations().map(a=>({currentTime:a.currentTime,playState:a.playState,timing:a.effect?.getComputedTiming()}))}})()`)
  await check('Select键盘确认后菜单真正收起，无可见残留', closedMenu.removed || closedMenu.state === 'closed' && (closedMenu.display === 'none' || Number(closedMenu.opacity) === 0), closedMenu)
  await check('SelectTrigger真实键盘选择改变本地迁移目标', `document.querySelector('[data-testid="case-move-target"]').textContent.includes('接口组 1')`)
  // 新场景用完整重载隔离；若关闭动画存在残留，上面的断言已保留失败，不能阻断后续控件/视觉检查。
  await reloadFixture()
  await wait(`window.appearanceFixture?.reads>0&&document.querySelector('[data-testid="quick-open"]')`)

  await click(`document.querySelector('[data-testid="quick-open"] [role="button"]')`)
  await wait(`document.querySelector('#quick-body')&&document.querySelector('input[aria-label="请求地址"]')`)
  await ev(`window.glassButton=[...document.querySelector('#quick-body').closest('[role="dialog"]').querySelectorAll('button')].find(e=>e.textContent.trim()==='新请求');true`)
  await mouse('mouseMoved', { x: 1, y: 1 }); await sleep(700)
  await wait(`window.glassButton.style.getPropertyValue('--liquid-refraction').includes('#')`)
  const beforeFilters = await ev(`[...document.querySelectorAll('svg defs filter')].map(e=>e.id)`)
  const parentBeforeHover = await ev(`(()=>{const e=window.glassButton.closest('[role="dialog"]'),r=e.getBoundingClientRect();return{x:r.x,y:r.y}})()`)
  const p = await point('window.glassButton')
  await mouse('mouseMoved', p); await sleep(180)
  const hover = await ev(`(()=>{${styleHelpers}const p=window.glassButton.closest('[role="dialog"]'),r=p.getBoundingClientRect();return{...style(window.glassButton),highlight:getComputedStyle(window.glassButton,'::before').opacity,parentMotion:p.dataset.liquidMotion||null,parent:{x:r.x,y:r.y,transform:getComputedStyle(p).transform,scale:getComputedStyle(p).scale}}})()`)
  await check('真实按钮hover保持透明果冻与高光、不二次触发父板果冻', hover.alpha === 0 && optionMaterial(hover) && hover.materialShadow !== 'none' && Number(hover.highlight) > .9 && hover.parent.x === parentBeforeHover.x && hover.parent.y === parentBeforeHover.y && hover.parent.transform === 'none' && hover.parent.scale === 'none', { ...hover, parentBeforeHover })
  await mouse('mousePressed', p, { button: 'left', buttons: 1, clickCount: 1 }); await sleep(180)
  const pressed = await ev(`(()=>{${styleHelpers}return style(window.glassButton)})()`)
  await check('真实按钮按下仅底板有局部弹性反馈，前景字形不缩放', pressed.transform === 'none' && pressed.filter === 'none' && pressed.materialTransform !== hover.materialTransform && pressed.optionMotion === 'true', { hover: hover.materialTransform, pressed })
  const pressedFilters = await ev(`[...document.querySelectorAll('svg defs filter')].map(e=>e.id)`)
  await check('按钮hover/按压本身不新增或重建SVG滤镜', JSON.stringify(beforeFilters) === JSON.stringify(pressedFilters), { beforeFilters, pressedFilters })
  await mouse('mouseReleased', p, { button: 'left', buttons: 0, clickCount: 1 })
  await mouse('mouseMoved', { x: 1, y: 1 }); await sleep(250)
  await click(`document.querySelector('input[aria-label="请求名称"]')`)
  await send('Input.insertText', { text: 'GLASS_KEYBOARD_ONLY' })
  await check('输入框真实键盘仍可编辑', `document.querySelector('input[aria-label="请求名称"]').value==='GLASS_KEYBOARD_ONLY'`)
  const tabs = await ev(`document.querySelectorAll('[role="tablist"][aria-label="请求标签"] [role="tab"]').length`)
  await ev(`[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='新标签').focus();true`)
  await key('Enter', 'Enter', 13)
  await wait(`document.querySelectorAll('[role="tablist"][aria-label="请求标签"] [role="tab"]').length===${tabs + 1}`)
  await check('玻璃按钮保留原生键盘Enter动作', `document.querySelectorAll('[role="tablist"][aria-label="请求标签"] [role="tab"]').length===${tabs + 1}`)
  await wait(`document.querySelector('#quick-body')`)
  const editors = await ev(`(()=>{${styleHelpers}return[document.querySelector('input[aria-label="请求地址"]'),document.querySelector('#quick-body')].map(e=>({...style(e),tag:e.tagName,textTransparent:e.classList.contains('text-transparent'),color:getComputedStyle(e).color,caret:getComputedStyle(e).caretColor,before:getComputedStyle(e,'::before').content}))})()`)
  await check('VarInput与CodeArea输入层保持透明，不滤字、不覆盖caret', editors.length === 2 && editors.every(e => e.textTransparent && e.alpha === 0 && e.backdrop === 'none' && e.filter === 'none' && e.caret !== 'rgba(0, 0, 0, 0)' && ['none', 'normal'].includes(e.before)), editors)
  const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  await writeFile(join(OUTPUT, 'glass-layers-controls.png'), Buffer.from(shot.data, 'base64'))
  }
  // surfaceOpacity和controlOpacity独立。0%完全透明只记录壁纸相关实测观察；
  // ≥4.5硬判据专测显式45%控件film+45%面板。先启用真实发送按钮，但不发送请求。
  for (const { mode, controlOpacity } of ['dark', 'light'].flatMap(mode => [0, 45].map(controlOpacity => ({ mode, controlOpacity })))) {
    await ev(`(async()=>{await window.appearanceFixture.seedVisualImage();window.appearanceFixture.external({mode:${JSON.stringify(mode)},surfaceOpacity:45,controlOpacity:${controlOpacity}});return true})()`)
    await reloadFixture()
    await wait(`window.appearanceFixture?.reads>0&&document.documentElement.classList.contains('dark')===${mode === 'dark'}&&document.querySelector('[data-testid="quick-open"]')`)
    await wait(`Number(document.documentElement.style.getPropertyValue('--surface-opacity'))===.45&&Number(document.documentElement.style.getPropertyValue('--control-opacity'))===${controlOpacity / 100}`)
    await click(`document.querySelector('[data-testid="quick-open"] [role="button"]')`)
    await wait(`document.querySelector('#quick-body')&&document.querySelector('[data-testid="quick-env"]')`)
    await ev(`(()=>{const e=document.querySelector('[data-testid="quick-env"]');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(e,'1');e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)
    await wait(`document.querySelector('[data-testid="quick-send"]')&&!document.querySelector('[data-testid="quick-send"]').disabled`)
    await mouse('mouseMoved', { x: 1, y: 1 }); await sleep(500)
    const capture = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    const imageName = 'glass-quick-' + mode + (controlOpacity === 45 ? '' : '-control0')
    await writeFile(join(OUTPUT, imageName + '.png'), Buffer.from(capture.data, 'base64'))
    const button = await ev(`(()=>{const e=document.querySelector('[data-testid="quick-send"]'),r=e.getBoundingClientRect(),s=getComputedStyle(e),root=getComputedStyle(document.documentElement);return{x:r.x,y:r.y,width:r.width,height:r.height,color:s.color,bg:s.backgroundColor,film:s.getPropertyValue('--control-film').trim(),controlOpacity:Number(root.getPropertyValue('--control-opacity')),surfaceOpacity:Number(root.getPropertyValue('--surface-opacity'))}})()`)
    const sample = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, clip: { x: button.x, y: button.y, width: button.width, height: button.height, scale: 1 } })
    const contrast = await ev(`(async()=>{const image=new Image();image.src=${JSON.stringify('data:image/png;base64,' + sample.data)};await image.decode();const c=document.createElement('canvas');c.width=image.naturalWidth;c.height=image.naturalHeight;const x=c.getContext('2d');x.drawImage(image,0,0);const points=[[5,.4],[5,.6],[c.width-6,.4],[c.width-6,.6]].map(([px,py])=>[px,Math.round(c.height*py)]),backgrounds=points.map(([px,py])=>[...x.getImageData(px,py,1,1).data].slice(0,3));x.clearRect(0,0,c.width,c.height);x.fillStyle=${JSON.stringify(button.color)};x.fillRect(0,0,1,1);const fg=[...x.getImageData(0,0,1,1).data].slice(0,3);const l=rgb=>rgb.map(n=>{const a=n/255;return a<=.04045?a/12.92:((a+.055)/1.055)**2.4}).reduce((s,v,i)=>s+v*[.2126,.7152,.0722][i],0);const ratios=backgrounds.map(bg=>(Math.max(l(fg),l(bg))+.05)/(Math.min(l(fg),l(bg))+.05));return{foreground:fg,backgrounds,points,ratios,min:Math.min(...ratios)}})()`)
    if (controlOpacity === 0) {
      const observation = { name: `${mode}0%交互控件透明背景下的实际文字对比度观察`, role: 'observation-only', surfaceOpacity: 45, controlOpacity: 0, screenshot: imageName + '.png', button, ...contrast, limitation: '0%控件film完全透明；对比度取决于当前壁纸、位置与面板，不能保证任意壁纸≥4.5，也不能作为45%半透明条件的通过证据。' }
      observations.push(observation)
      console.log('OBSERVATION ' + JSON.stringify(observation))
      continue
    }
    await check(`${mode}显式45%控件film与45%面板的主按钮实际文字对比度≥4.5`, button.controlOpacity === .45 && button.surfaceOpacity === .45 && contrast.min >= 4.5, { surfaceOpacity: 45, controlOpacity: 45, button, ...contrast })
    await click(`document.querySelector('select[aria-label="从已有用例载入"]')`)
    await sleep(300)
    const menuShot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    await writeFile(join(OUTPUT, imageName + '-load-menu.png'), Buffer.from(menuShot.data, 'base64'))
    await key('Escape', 'Escape', 27)
  }
} catch (e) {
  fatal = e.stack || String(e); console.error(fatal); checks.push({ name: '完整专项执行', passed: false, detail: fatal })
} finally {
  try {
    // OPTION同样常驻材质；核实际filter和owner双向一一对应，不能再只计大容器。
    // 解码中的defs尚未绑定owner，几何/归属稳定250ms后在同一任务内收样。
    state = await ev(`new Promise(resolve=>{
      const started=performance.now();let signature='',quietSince=null;
      const sample=()=>{
        const eligible='[data-slot="card"],[data-slot="dialog-content"],[data-slot="select-content"],[data-slot="sheet-content"],.glass-panel,.glass-card,[role="listbox"],[data-liquid-option-glass]';
        const nodes=[...document.querySelectorAll('[style]')].filter(e=>e.style.getPropertyValue('--liquid-refraction'));
        const owners=nodes.map(e=>{const s=getComputedStyle(e),r=e.getBoundingClientRect();return{slot:e.dataset.slot||null,option:e.dataset.liquidOptionGlass==='true',scene:e.dataset.liquidScene==='true',refraction:e.style.getPropertyValue('--liquid-refraction'),connected:e.isConnected,eligible:e.matches(eligible),hidden:!!e.closest('[hidden]')||s.display==='none'||s.visibility==='hidden',rect:[r.x,r.y,r.width,r.height]}});
        const filters=[...document.querySelectorAll('svg defs filter')].map(f=>({id:f.id,owners:owners.filter(o=>o.refraction.includes('#'+f.id+'"'))}));
        const valid=owners.length===filters.length&&owners.every(o=>o.connected&&o.eligible&&!o.hidden&&o.rect[2]>0&&o.rect[3]>0&&filters.filter(f=>o.refraction.includes('#'+f.id+'"')).length===1)&&filters.every(f=>f.owners.length===1);
        return{owners,filters,valid};
      };
      const tick=now=>{const material=sample(),next=JSON.stringify(material);if(!material.valid||next!==signature){signature=next;quietSince=material.valid?now:null}const stableMs=quietSince===null?0:now-quietSince;if(material.valid&&stableMs>=250||now-started>=12000){resolve({requests:window.appearanceFixture?.requests,unexpected:window.appearanceFixture?.unexpected,submitted:window.appearanceFixture?.submitted,settings:window.appearanceFixture?.saved.settings,filters:material.filters.length,owners:material.owners.length,materialOwners:material.owners,filterOwners:material.filters,ownerBijection:material.valid,settled:material.valid&&stableMs>=250,stableMs,elapsedMs:now-started});return}requestAnimationFrame(tick)};requestAnimationFrame(tick);
    })`)
  } catch {}
  await check('全mock没有业务请求或外网漏出', !blocked.length && !state?.unexpected?.length && !(state?.requests || []).some(r => r.m !== 'GET' && r.p !== '/api/appearance' && !r.p.startsWith('/api/apitest/workspaces/')), { blocked, unexpected: state?.unexpected })
  await check('页面无运行异常或静态资源失败', !exceptions.length && !failedResources.length && loadedResources.every(r => r.status >= 200 && r.status < 400), { exceptions, failedResources })
  await check('SURFACE和OPTION各持唯一有效SVG材质，无重复owner或孤儿滤镜', state?.settled && state.stableMs >= 250 && state.ownerBijection && Number.isInteger(state.filters) && state.filters === state.owners && state.filterOwners.every(f => f.owners.length === 1), { filters: state?.filters, owners: state?.owners, stableMs: state?.stableMs, settled: state?.settled, filterOwners: state?.filterOwners })
  const urls = [...new Set([APP, ...loadedResources.filter(r => ['Script', 'Stylesheet'].includes(r.type)).map(r => r.url)])]
  for (const url of urls) {
    if (new URL(url).origin !== new URL(APP).origin) continue
    try { const response = await fetch(url), bytes = Buffer.from(await response.arrayBuffer()); staticEvidence.push({ url, status: response.status, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }) } catch (e) { staticEvidence.push({ url, error: e.message }) }
  }
  const report = { at: new Date().toISOString(), app: APP, cdp: CDP, scope: process.env.SP_GLASS_VISUAL_ONLY === '1' ? 'visual screenshots; explicit 45% control-film/45% panel contrast assertions; 0% control contrast observations only; functional stages explicitly excluded' : 'headless functional/material contracts; explicit 45% control-film/45% panel contrast assertions; 0% control contrast observations only; GPU frame pacing is a separate check', passed: checks.every(c => c.passed), checks, observations, fatal, staticEvidence, loadedResources, blocked, exceptions, failedResources, nativeDialogs, fixtureState: state }
  await writeFile(join(OUTPUT, 'glass-layers-results.json'), JSON.stringify(report, null, 2))
  try { await send('Page.close') } catch {}
  ws.close()
  console.log(JSON.stringify({ passed: report.passed, checks: checks.length, failed: checks.filter(c => !c.passed).map(c => c.name), evidence: join(OUTPUT, 'glass-layers-results.json'), staticEvidence }))
  process.exitCode = report.passed ? 0 : 1
}
