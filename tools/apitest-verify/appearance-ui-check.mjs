import { requiredUiUrl } from './isolated-ui.mjs'
// 外观专项浏览器回归：真实 Chrome、独立静态产物、全部 API 为本机夹具。
// SP_PLATFORM_UI_CHECK_SCRIPT="$PWD/tools/apitest-verify/appearance-ui-check.mjs" \
// SP_PLATFORM_UI_PORT=18912 SP_PLATFORM_UI_CDP_PORT=9358 bash tools/apitest-verify/run-platform-ui.sh
// 不启动 Java / ADB / 正式服务；CDP 对漏出的 API 与外网请求作第二层拦截。
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'

const APP = requiredUiUrl('SP_APP_URL')
const CDP = requiredUiUrl('SP_CDP')
const OUTPUT = process.env.SP_OUTPUT_DIR || '/tmp/sudpanel-appearance-ui'
for (const raw of [APP, CDP]) {
  const url = new URL(raw)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || ['18790', '9222', '9223'].includes(url.port)) throw Error('必须使用独立回环 HTTP/CDP 端口')
}
if (new URL(APP).port === new URL(CDP).port) throw Error('HTTP/CDP 端口不可相同')
await mkdir(OUTPUT, { recursive: true })
const target = await (await fetch(CDP + '/json/new?about:blank', { method: 'PUT' })).json()
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
let nextId = 0, scriptId, fixtureState
const pending = new Map(), checks = [], exceptions = [], blocked = [], sessions = [], resources = []
const staticRequests = new Map(), loadedResources = [], failedResources = []
const isStaticHttp = raw => { const u = new URL(raw); return /^https?:$/.test(u.protocol) && !u.pathname.startsWith('/api/') }
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++nextId
  const timer = setTimeout(() => { pending.delete(id); reject(Error('CDP deadline ' + method)) }, 15000)
  pending.set(id, message => { clearTimeout(timer); message.error ? reject(Error(JSON.stringify(message.error))) : resolve(message.result) })
  ws.send(JSON.stringify({ id, method, params }))
})
ws.addEventListener('message', event => {
  const message = JSON.parse(event.data)
  if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text)
  if (message.method === 'Network.requestWillBeSent') {
    const url = new URL(message.params.request.url)
    if (url.protocol === 'http:' || url.protocol === 'https:') resources.push(url.origin + url.pathname)
    if (isStaticHttp(url.href)) staticRequests.set(message.params.requestId, { url: url.href, type: message.params.type, loaderId: message.params.loaderId })
  }
  if (message.method === 'Network.responseReceived' && isStaticHttp(message.params.response.url)) {
    const { requestId, response, type, loaderId } = message.params
    loadedResources.push({ requestId, url: response.url, type, loaderId, status: response.status, mimeType: response.mimeType, fromDiskCache: !!response.fromDiskCache, fromServiceWorker: !!response.fromServiceWorker })
  }
  if (message.method === 'Network.loadingFailed' && staticRequests.has(message.params.requestId)) {
    failedResources.push({ ...staticRequests.get(message.params.requestId), error: message.params.errorText, canceled: !!message.params.canceled })
  }
  if (message.method === 'Fetch.requestPaused') {
    const { requestId, request } = message.params
    const url = new URL(request.url)
    if (url.origin === new URL(APP).origin && url.pathname === '/api/appearance/background' && request.method === 'GET') {
      // CSS背景图片不经过window.fetch；仅此fixture端点在CDP层返回合成图片，仍不访问真实服务。
      void (async () => {
        const result = await ev(`window.appearanceFixture.imageResponse(${JSON.stringify(url.searchParams.get('sha256'))})`)
        await send('Fetch.fulfillRequest', { requestId, responseCode: result.status, responseHeaders: [{ name: 'Content-Type', value: result.contentType }, { name: 'Cache-Control', value: 'no-store' }], body: result.base64 })
      })().catch(error => exceptions.push(error.message))
      return
    }
    const allowed = url.origin === new URL(APP).origin && !url.pathname.startsWith('/api/')
    if (!allowed) blocked.push({ url: url.origin + url.pathname, method: request.method })
    void send(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', allowed ? { requestId } : { requestId, errorReason: 'BlockedByClient' }).catch(error => exceptions.push(error.message))
  }
  if (pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id) }
})
const ev = async expression => {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails))
  return result.result.value
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const frames = () => ev('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
// 按视口与祖先裁剪独立计算可见性；离屏面板应回收，不能再用非零布局尺寸判资源归属。
const materialVisible = `(e=>{const r=e.getBoundingClientRect();let l=Math.max(0,r.left),t=Math.max(0,r.top),right=Math.min(innerWidth,r.right),bottom=Math.min(innerHeight,r.bottom);for(let p=e.parentElement;p;p=p.parentElement){const s=getComputedStyle(p),b=p.getBoundingClientRect();if(/hidden|clip|scroll|auto/.test(s.overflowX)){l=Math.max(l,b.left);right=Math.min(right,b.right)}if(/hidden|clip|scroll|auto/.test(s.overflowY)){t=Math.max(t,b.top);bottom=Math.min(bottom,b.bottom)}}return r.width>0&&r.height>0&&right>=l&&bottom>=t})`
const wait = async (expression, timeout = 15000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try { if (await ev(`Boolean(${expression})`)) return } catch (error) { if (!/Execution context was destroyed|Cannot find context|Inspected target navigated/.test(error.message)) throw error }
    await sleep(60)
  }
  throw Error('UI deadline ' + expression + '\n' + await ev('document.body.innerText.slice(-4000)'))
}
const click = async selector => {
  // Radix退出动画期间遮罩仍拦截指针；不能用其关闭中的一帧误判按钮无响应。
  await wait(`!document.querySelector('[data-slot="dialog-overlay"][data-state="closed"]')`)
  const point = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`)
  for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point })
  await frames()
}
const dialog = '[data-testid="appearance-dialog"][data-state="open"]'
const dlg = `document.querySelector(${JSON.stringify(dialog)})`
const button = text => `[...${dlg}.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(text)})`
const clickText = async text => { await wait(`${dlg}&&!!(${button(text)})`); await ev(`(${button(text)}).click()`); await frames() }
const fill = async (label, value) => {
  await ev(`(()=>{const e=${dlg}.querySelector('input[aria-label='+JSON.stringify(${JSON.stringify(label)})+']');if(!e||e.matches(':disabled'))throw Error('unavailable appearance field '+${JSON.stringify(label)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(String(value))});e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await frames()
}
const inputValue = label => `${dlg}?.querySelector('input[aria-label='+JSON.stringify(${JSON.stringify(label)})+']')?.value`
const pressEscape = async () => {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await frames()
}
const movePointer = async (point, dragging = false) => {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: dragging ? 'left' : 'none', buttons: dragging ? 1 : 0 })
  await frames()
}
const nativeKey = async key => {
  for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: key === 'Enter' ? 13 : 40 })
  await frames()
}
const check = async (name, expression) => {
  const detail = typeof expression === 'string' ? await ev(expression) : expression
  checks.push({ name, passed: !!detail })
  console.log((detail ? 'PASS ' : 'FAIL ') + name)
}
const shot = async name => {
  await frames()
  const result = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  await writeFile(join(OUTPUT, name + '.png'), Buffer.from(result.data, 'base64'))
}
// 只解码Chrome真实截图，不读取DOM颜色代替像素。支持Chrome输出的8位RGB/RGBA非交错PNG。
const pixels = png => {
  let width, height, channels, compressed = []
  for (let offset = 8; offset < png.length;) {
    const size = png.readUInt32BE(offset), type = png.toString('ascii', offset + 4, offset + 8), data = png.subarray(offset + 8, offset + 8 + size)
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); channels = data[9] === 6 ? 4 : data[9] === 2 ? 3 : 0; if (data[8] !== 8 || !channels || data[12]) throw Error('unsupported screenshot PNG') }
    if (type === 'IDAT') compressed.push(data)
    offset += size + 12
  }
  const raw = inflateSync(Buffer.concat(compressed)), stride = width * channels, decoded = Buffer.alloc(stride * height)
  const paeth = (a, b, c) => { const p = a + b - c, x = Math.abs(p - a), y = Math.abs(p - b), z = Math.abs(p - c); return x <= y && x <= z ? a : y <= z ? b : c }
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? decoded[y * stride + x - channels] : 0, b = y ? decoded[(y - 1) * stride + x] : 0, c = y && x >= channels ? decoded[(y - 1) * stride + x - channels] : 0
      const add = [0, a, b, Math.floor((a + b) / 2), paeth(a, b, c)][filter]
      if (add === undefined) throw Error('unsupported screenshot PNG filter')
      decoded[y * stride + x] = (raw[y * (stride + 1) + 1 + x] + add) & 255
    }
  }
  return { width, height, channels, data: decoded }
}
const capturePixels = async (clip, name) => {
  const result = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, clip: { ...clip, scale: 1 } })
  const png = Buffer.from(result.data, 'base64')
  if (name) await writeFile(join(OUTPUT, name + '.png'), png)
  return pixels(png)
}
const luma = p => {
  let sum = 0
  for (let i = 0; i < p.data.length; i += p.channels) sum += (p.data[i] * .2126 + p.data[i + 1] * .7152 + p.data[i + 2] * .0722) / 255
  return sum / (p.width * p.height)
}
const open = async () => {
  await wait(`document.querySelector('button[aria-label="外观设置"]')&&!document.querySelector('button[aria-label="外观设置"]').disabled`)
  await wait(`!document.querySelector('[data-testid="appearance-dialog"]')`)
  await click('button[aria-label="外观设置"]')
  await wait(`${dlg}&&${dlg}.querySelector('fieldset')&&!${dlg}.querySelector('fieldset').disabled`)
  await sleep(180)
}
const close = async () => { await clickText('取消'); await wait(`!${dlg}`); await sleep(180) }
const cssSnapshot = `(()=>{const r=document.documentElement;return{dark:r.classList.contains('dark'),reduced:r.dataset.reducedEffects,vars:Object.fromEntries(['--page-color-a','--page-color-b','--primary','--primary-foreground','--surface-opacity','--glass-blur','--glass-radius','--surface-shadow-alpha'].map(k=>[k,r.style.getPropertyValue(k)]))}})()`
const dumpFixture = `(()=>{const f=window.appearanceFixture;return f?{saved:f.saved,reads:f.reads,puts:f.puts,requests:f.requests,unexpected:f.unexpected,monitorReads:f.monitorReads,monitorIndex:f.monitorIndex,submitted:f.submitted}:null})()`
const reloadFixture = async () => {
  const old = await ev('window.appearanceFixture.loadToken')
  await send('Page.reload', { ignoreCache: true })
  await wait(`window.appearanceFixture?.loadToken&&window.appearanceFixture.loadToken!==${JSON.stringify(old)}`)
}

const checkLiveMaterialStability = async () => {
  // 首轮ResizeObserver及布局完成后再计数；随后10秒包含真实4Hz图表更新和指针跨控件/边界。
  await movePointer({ x: 1, y: 1 }); await wait(`!document.querySelector('[data-liquid-option-motion]')`)
  await wait(`[...document.querySelectorAll('[data-liquid-option-glass]')].every(e=>e.getAnimations().every(a=>a.playState!=='running'))`)
  await frames(3)
  const geometry = await ev(`(()=>{const e=window.appearanceMotionNode,r=e.getBoundingClientRect(),b=document.querySelector('[data-testid="monitor-live-pause"]').getBoundingClientRect();return{blank:{x:r.left+r.width*.7,y:r.top+12},control:{x:b.left+b.width/2,y:b.top+b.height/2},outside:{x:Math.max(1,r.left-7),y:r.top+12},clip:{x:Math.floor(r.left+r.width*.8),y:Math.floor(r.top+14),width:24,height:10}}})()`)
  await ev(`(()=>{
    const e=window.appearanceMotionNode;
    const signature=()=>{const p=getComputedStyle(e),a=getComputedStyle(e,'::after');return JSON.stringify({background:p.backgroundColor,blur:p.backdropFilter,filter:p.filter,opacity:p.opacity,film:p.getPropertyValue('--glass-material').trim(),scene:p.getPropertyValue('--scene-image').trim(),afterContent:a.content,afterFilter:a.filter,afterBlur:a.backdropFilter,afterMask:a.maskImage})};
    const ids=()=>[...document.querySelectorAll('svg defs filter')].map(x=>({id:x.id,width:x.getAttribute('width'),height:x.getAttribute('height')}));
    const trace=window.appearanceMaterialTrace={started:performance.now(),reads:window.appearanceFixture.monitorReads,last:document.querySelector('[data-testid="monitor-live-monitor"]').getAttribute('data-live-last-index'),initial:ids(),signature:signature(),changes:[],motionFlips:0,samples:[],added:[],removed:[]};
    trace.observer=new MutationObserver(records=>{for(const r of records){if(r.type==='attributes'&&r.target===e)trace.motionFlips++;if(r.type==='childList')for(const [key,nodes] of [['added',r.addedNodes],['removed',r.removedNodes]])for(const n of nodes)if(n instanceof Element){const fs=[...(n.matches('filter')?[n]:[]),...n.querySelectorAll('filter')];for(const f of fs)trace[key].push({t:performance.now()-trace.started,id:f.id,width:f.getAttribute('width'),height:f.getAttribute('height'),option:[...document.querySelectorAll('[data-liquid-option-glass]')].some(e=>e.style.getPropertyValue('--liquid-refraction').includes('#'+f.id))})}}});
    trace.observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['data-liquid-hover']});
    trace.timer=setInterval(()=>{const s=signature();if(s!==trace.signature)trace.changes.push({t:performance.now()-trace.started,signature:s});trace.samples.push({t:performance.now()-trace.started,filters:ids(),optionIds:[...document.querySelectorAll('[data-liquid-option-glass]')].map(e=>e.style.getPropertyValue('--liquid-refraction')),last:document.querySelector('[data-testid="monitor-live-monitor"]').getAttribute('data-live-last-index')})},100);return true;
  })()`)
  const start = Date.now(), brightness = []
  // GPU截图耗时随负载变化；完整观察至少10秒且至少30张，20秒内不足即失败。
  while (Date.now() - start < 20000 && (Date.now() - start < 10000 || brightness.length < 30)) {
    const elapsed = Date.now() - start
    const point = elapsed < 2000 ? geometry.blank : elapsed < 6000 ? (Math.floor(elapsed / 500) % 2 ? geometry.control : geometry.blank) : (Math.floor(elapsed / 400) % 2 ? geometry.outside : geometry.blank)
    await movePointer(point)
    const image = await capturePixels(geometry.clip)
    brightness.push({ t: Date.now() - start, mean: luma(image) })
    await sleep(70)
  }
  const captureDuration = Date.now() - start
  await movePointer({x:1,y:1});await wait(`!document.querySelector('[data-liquid-option-motion]')`)
  const result = await ev(`(()=>{const t=window.appearanceMaterialTrace;clearInterval(t.timer);t.observer.disconnect();return{duration:performance.now()-t.started,reads:window.appearanceFixture.monitorReads-t.reads,firstIndex:t.last,lastIndex:document.querySelector('[data-testid="monitor-live-monitor"]').getAttribute('data-live-last-index'),initial:t.initial,final:[...document.querySelectorAll('svg defs filter')].map(x=>({id:x.id,width:x.getAttribute('width'),height:x.getAttribute('height')})),changes:t.changes,motionFlips:t.motionFlips,samples:t.samples,added:t.added,removed:t.removed}})()`)
  result.brightness = brightness
  result.captureDuration = captureDuration
  result.maxBrightnessJump = Math.max(...brightness.slice(1).map((x, i) => Math.abs(x.mean - brightness[i].mean)))
  await writeFile(join(OUTPUT, 'appearance-4hz-material-trace.json'), JSON.stringify(result, null, 2))
  await check('连续10秒监测保持250ms采样与实际曲线更新，鼠标穿越不重挂页面', result.reads >= 34 && Number(result.lastIndex) - Number(result.firstIndex) >= 34)
  checks.at(-1).detail = { duration: result.duration, reads: result.reads, firstIndex: result.firstIndex, lastIndex: result.lastIndex, motionFlips: result.motionFlips }
  await check('4Hz正文更新和指针进出保持常态材质身份且无孤儿滤镜', result.initial.length > 0 && result.added.every(x=>x.option) && !result.removed.some(x=>result.initial.some(f=>f.id===x.id)) && JSON.stringify(result.initial) === JSON.stringify(result.final) && result.samples.every(x=>x.filters.length<=result.initial.length+x.optionIds.length&&x.filters.every(f=>result.initial.some(i=>i.id===f.id)||x.optionIds.some(id=>id.includes('#'+f.id)))))
  checks.at(-1).detail = { initial: result.initial, final: result.final, added: result.added, removed: result.removed }
  await check('hover与交互控件切换不交换材质底色/模糊模式，真实画面无突发亮度跳变', result.motionFlips >= 4 && result.changes.length === 0 && captureDuration >= 10000 && captureDuration <= 20000 && brightness.length >= 30 && result.maxBrightnessJump < .12)
  checks.at(-1).detail = { samples: brightness.length, captureDuration, minDuration: 10000, maxDuration: 20000, maxBrightnessJump: result.maxBrightnessJump, materialChanges: result.changes, patch: geometry.clip }
  await movePointer({ x: 1, y: 1 }); await wait(`!window.appearanceMotionNode.dataset.liquidMotion`)
  await shot('appearance-4hz-material-stable')
}

const checkForegroundSampling = async () => {
  // 棋盘是同源blob根壁纸，不再把父业务DOM作为大面板取景源；洋红文字单独核字形。
  await ev(`(async()=>{const root=document.documentElement,c=document.createElement('canvas');c.width=innerWidth;c.height=innerHeight;const ctx=c.getContext('2d');for(let y=0;y<c.height;y+=22)for(let x=0;x<c.width;x+=22){ctx.fillStyle=(Math.floor(x/22)+Math.floor(y/22))%2?'#17212d':'#b9c3ce';ctx.fillRect(x,y,22,22)}const blob=await new Promise(resolve=>c.toBlob(resolve,'image/png'));if(!blob)throw Error('wallpaper fixture encoding failed');const source=URL.createObjectURL(blob);window.appearanceProbeWallpaper={source,image:root.style.getPropertyValue('--page-background-image'),custom:root.getAttribute('data-custom-background')};root.style.setProperty('--page-background-image','url('+JSON.stringify(source)+')');root.dataset.customBackground='true';const h=document.createElement('div');h.id='appearance-visual-probe';h.style.cssText='position:fixed;left:320px;top:140px;width:1080px;height:340px;z-index:60;background:rgb(0,160,0)';h.innerHTML='<style>#appearance-probe-card.visual-reference::after{filter:blur(var(--glass-blur)) saturate(1.12)!important}</style><div data-slot="card" id="appearance-probe-card" style="position:absolute;inset:0;--surface-glass:rgba(20,30,40,.35);--glass-blur:0px;border:1px solid rgba(255,255,255,.3);border-radius:24px"><span id="appearance-probe-text" style="position:absolute;left:40px;top:8px;display:inline-block;color:rgb(255,0,255);font:700 24px/30px monospace;white-space:nowrap;text-shadow:none">SELF47 GLASS</span><button style="position:absolute;right:30px;top:60px">真实控件</button></div>';document.body.append(h);window.appearanceProbe=document.querySelector('#appearance-probe-card');return true})()`)
  try {
    await wait(`window.appearanceProbe.style.getPropertyValue('--liquid-refraction').includes('url')&&getComputedStyle(window.appearanceProbe,'::after').backgroundImage.includes(window.appearanceProbeWallpaper.source)`)
    const clip = { x: 320, y: 140, width: 1080, height: 110 }
    const mask = (image, rect, referenceRect = rect) => {
      const points = [], outside = []
      for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
        const i = (y * image.width + x) * image.channels
        if (image.data[i] > 175 && image.data[i + 1] < 110 && image.data[i + 2] > 175) {
          const raw = [x + clip.x - rect.left, y + clip.y - rect.top]
          // CDP pointer拖动有真实scale/rotate；归一至文字框后比较字形，不能把正常果冻缩放当复制。
          const p = [raw[0] * referenceRect.width / rect.width, raw[1] * referenceRect.height / rect.height]; points.push(p)
          if (raw[0] < -2 || raw[0] > rect.width + 2 || raw[1] < -2 || raw[1] > rect.height + 2) outside.push(p)
        }
      }
      return { points, outside }
    }
    const rect = () => ev(`(()=>{const r=document.querySelector('#appearance-probe-text').getBoundingClientRect();return{left:r.left,top:r.top,width:r.width,height:r.height}})()`)
    const results = [], refraction = []
    for (const blur of [0, 20]) {
      await ev(`window.appearanceProbe.style.setProperty('--glass-blur','${blur}px');window.appearanceProbe.classList.add('visual-reference');true`)
      await movePointer({ x: 1, y: 1 }); await sleep(300)
      const referenceRect = await rect()
      const reference = mask(await capturePixels(clip, 'appearance-foreground-reference-blur' + blur), referenceRect)
      const sceneReference = blur === 0 ? await capturePixels({ x: 320, y: 140, width: 1080, height: 340 }, 'appearance-scene-reference') : null
      if (reference.points.length < 100) throw Error('前景像素夹具未正确绘制')
      const referenceSet = new Set(reference.points.map(([x, y]) => Math.round(x) + ':' + Math.round(y)))
      const similar = ([x, y]) => { for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) if (referenceSet.has((Math.round(x) + dx) + ':' + (Math.round(y) + dy))) return true; return false }
      // 校准检测器：人为追加12px偏移的相同文字必须能被识别；只作用本机测试夹具。
      await ev(`(()=>{const e=document.querySelector('#appearance-probe-text'),n=e.cloneNode(true);n.id='appearance-probe-duplicate';n.style.left='52px';e.parentElement.append(n);return true})()`)
      const duplicated = mask(await capturePixels(clip), await rect())
      const calibration = duplicated.points.filter(p => !similar(p)).length
      await ev(`document.querySelector('#appearance-probe-duplicate').remove();window.appearanceProbe.classList.remove('visual-reference');true`)
      await frames()
      if (sceneReference) {
        const actual = await capturePixels({ x: 320, y: 140, width: 1080, height: 340 }, 'appearance-scene-refracted')
        const compare = predicate => { let count = 0, changed = 0, peak = 0; for (let y = 0; y < actual.height; y++) for (let x = 0; x < actual.width; x++) if (predicate(x, y)) { const i = (y * actual.width + x) * actual.channels, j = (y * sceneReference.width + x) * sceneReference.channels, delta = Math.max(...[0, 1, 2].map(k => Math.abs(actual.data[i + k] - sceneReference.data[j + k]))); count++; if (delta >= 12) changed++; peak = Math.max(peak, delta) } return { count, changed, fraction: changed / count, peak } }
        refraction.push({ edge: compare((x, y) => y >= 45 && y < 295 && (x >= 5 && x < 23 || x >= 1057 && x < 1075)), center: compare((x, y) => x >= 400 && x < 800 && y >= 120 && y < 220) })
        await ev(`document.querySelector('#appearance-visual-probe').style.backgroundColor='rgb(180,0,0)';true`); await frames()
        const recoloredParent = await capturePixels({ x: 320, y: 140, width: 1080, height: 340 }, 'appearance-scene-parent-recolored')
        let changed = 0, peak = 0, count = 0
        for (let y = 120; y < 220; y++) for (let x = 400; x < 800; x++) { const i = (y * actual.width + x) * actual.channels, j = (y * recoloredParent.width + x) * recoloredParent.channels, delta = Math.max(...[0, 1, 2].map(k => Math.abs(actual.data[i + k] - recoloredParent.data[j + k]))); count++; if (delta >= 2) changed++; peak = Math.max(peak, delta) }
        await check('父业务背景从绿变红不改变大面板中心根壁纸像素', changed === 0 && peak < 2)
        checks.at(-1).detail = { count, changed, peak, channelDelta: 2, source: 'same-origin blob root wallpaper; parent DOM only recolored' }
        await ev(`document.querySelector('#appearance-visual-probe').style.backgroundColor='rgb(0,160,0)';true`)
      }
      for (const phase of ['idle', 'hover', 'drag', 'release']) {
        if (phase === 'hover') await movePointer({ x: 1100, y: 151 })
        if (phase === 'drag') {
          await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, x: 1100, y: 151 })
          await movePointer({ x: 1165, y: 181 }, true)
        }
        if (phase === 'release') {
          await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: 1165, y: 181 }); await movePointer({ x: 1, y: 1 })
          await wait(`!window.appearanceProbe.dataset.liquidMotion`)
        }
        await sleep(250)
        const actualRect = await rect()
        const actual = mask(await capturePixels(clip, 'appearance-foreground-' + phase + '-blur' + blur), actualRect, referenceRect)
        results.push({ blur, phase, pixels: actual.points.length, reference: reference.points.length, outside: actual.outside.length, spill: actual.points.filter(p => !similar(p)).length, calibration, referenceRect, actualRect, materialFilter: await ev(`getComputedStyle(window.appearanceProbe,'::after').filter`) })
      }
    }
    const material = await ev(`(()=>{const e=window.appearanceProbe,p=getComputedStyle(e),a=getComputedStyle(e,'::after');return{scene:e.dataset.liquidScene,source:window.appearanceProbeWallpaper.source,background:p.backgroundColor,blur:p.backdropFilter,foregroundFilter:p.filter,isolation:p.isolation,film:p.getPropertyValue('--glass-material').trim(),ownRefraction:e.style.getPropertyValue('--liquid-refraction'),afterContent:a.content,afterFilter:a.filter,afterImage:a.backgroundImage,afterBlur:a.backdropFilter,afterMask:a.maskImage}})()`)
    await check('长玻璃面板在0/20px模糊及真实悬停拖动时无自身文字多重采样', results.every(r => r.outside === 0 && r.spill <= Math.max(6, r.reference * .03) && r.pixels >= r.reference * .75 && r.pixels <= r.reference * 1.15 && r.calibration > r.reference * .03))
    checks.at(-1).detail = results
    await check('固定根壁纸真实边缘折射有像素变化，中心保持原纹理', refraction.length === 1 && refraction.every(r => r.edge.changed >= 20 && r.edge.fraction >= .01 && r.edge.peak >= 24 && r.center.fraction <= .02))
    checks.at(-1).detail = { threshold: { channelDelta: 12, minEdgePixels: 20, minEdgeFraction: .01, minEdgePeak: 24, maxCenterFraction: .02 }, samples: refraction }
    const materialId = material.ownRefraction.match(/#([^"\)]+)/)?.[1]
    await check('长面板独立根壁纸层持有有效折射与0/20px模糊，宿主和前景不取父业务', material.scene === 'true' && material.background !== 'rgba(0, 0, 0, 0)' && material.blur === 'none' && material.foregroundFilter === 'none' && material.isolation === 'isolate' && !['none', 'normal'].includes(material.afterContent) && !!materialId && material.afterFilter.includes(materialId) && material.afterImage.includes(material.source) && material.afterBlur === 'none' && material.afterMask === 'none' && results.every(r => r.materialFilter.includes(materialId) && r.materialFilter.includes('blur(' + r.blur + 'px)')))
    checks.at(-1).detail = material
  } finally {
    await ev(`(()=>{const root=document.documentElement,s=window.appearanceProbeWallpaper;document.querySelector('#appearance-visual-probe')?.remove();if(s.image)root.style.setProperty('--page-background-image',s.image);else root.style.removeProperty('--page-background-image');if(s.custom===null)root.removeAttribute('data-custom-background');else root.setAttribute('data-custom-background',s.custom);URL.revokeObjectURL(s.source);delete window.appearanceProbe;delete window.appearanceProbeWallpaper;return true})()`)
  }
  await sleep(300)
}

const checkUrlPixels = async mode => {
  await movePointer({ x: 1, y: 1 }); await sleep(300)
  const g = await ev(`(()=>{const e=document.querySelector('input[aria-label="请求地址"]'),l=e.previousElementSibling,r=e.getBoundingClientRect();return{clip:{x:Math.ceil(r.left+8),y:Math.ceil(r.top+4),width:Math.floor(Math.min(r.width-16,450)),height:Math.floor(r.height-8)},blur:getComputedStyle(e).backdropFilter,layerVisibility:getComputedStyle(l).visibility,text:l.textContent}})()`)
  const actual = await capturePixels(g.clip, 'appearance-url-visible-' + mode)
  await ev(`document.querySelector('input[aria-label="请求地址"]').previousElementSibling.style.visibility='hidden';true`)
  await frames()
  const hidden = await capturePixels(g.clip, 'appearance-url-hidden-' + mode)
  await ev(`document.querySelector('input[aria-label="请求地址"]').previousElementSibling.style.removeProperty('visibility');true`)
  let strong = 0, peak = 0
  for (let i = 0; i < actual.data.length; i += actual.channels) {
    const difference = Math.max(...[0, 1, 2].map(j => Math.abs(actual.data[i + j] - hidden.data[i + j])))
    peak = Math.max(peak, difference); if (difference >= 48) strong++
  }
  await check(`${mode}主题真实URL字形像素清晰可见，透明输入不模糊下方文字层`, g.blur === 'none' && g.layerVisibility === 'visible' && g.text.includes('appearance-fixture') && strong > 100)
  checks.at(-1).detail = { ...g, strongGlyphPixels: strong, peakDifference: peak, comparison: 'actual screenshot versus same URL highlight layer hidden; RGB max delta >=48' }
}

const checkHighlightLifecycle = async () => {
  const state = () => ev(`(()=>{const e=window.appearanceMotionNode,s=getComputedStyle(e),b=getComputedStyle(e,'::before');return{opacity:parseFloat(b.opacity),background:b.backgroundImage,lightX:s.getPropertyValue('--liquid-light-x').trim(),lightY:s.getPropertyValue('--liquid-light-y').trim(),transform:s.transform,motion:e.dataset.liquidMotion||null}})()`)
  await movePointer({ x: 1, y: 1 }); await wait(`!window.appearanceMotionNode.dataset.liquidMotion`); await sleep(300)
  const idle = await state(), point = await ev(`(()=>{const r=window.appearanceMotionNode.getBoundingClientRect();return{x:r.left+r.width*.83,y:r.top+12}})()`)
  await movePointer(point); await sleep(300)
  // 截图可能引起可见Chrome重绘/命中同步；留图后重新建立hover，再开始独立淡出测量。
  await shot('appearance-highlight-hover')
  await movePointer(point); await sleep(300)
  const hovered = await state()
  // 在真实CDP移出事件前布置浏览器内采样；不能用跨进程往返完成后的伪35ms序号观察140ms淡出。
  await ev(`(()=>{
    const e=window.appearanceMotionNode;
    const trace=window.appearanceHighlightTrace={armedAt:performance.now(),eventAt:null,event:null,events:[],done:false,error:null,samples:[]};
    const sample=phase=>{const now=performance.now(),s=getComputedStyle(e),b=getComputedStyle(e,'::before');trace.samples.push({t:now-trace.eventAt,now,phase,opacity:parseFloat(b.opacity),background:b.backgroundImage,lightX:s.getPropertyValue('--liquid-light-x').trim(),lightY:s.getPropertyValue('--liquid-light-y').trim(),transform:s.transform,motion:e.dataset.liquidMotion||null})};
    const finish=()=>{trace.done=true;cancelAnimationFrame(trace.frame);clearTimeout(trace.timeout);document.removeEventListener('pointermove',out,true)};
    const frame=()=>{sample('raf');if(performance.now()-trace.eventAt>=900)finish();else trace.frame=requestAnimationFrame(frame)};
    const out=event=>{
      const now=performance.now(),r=e.getBoundingClientRect(),detail={type:event.type,x:event.clientX,y:event.clientY,now,isTrusted:event.isTrusted,target:event.target instanceof Element?event.target.tagName:null};
      trace.events.push(detail);
      const outside=event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom;
      if(trace.eventAt!==null||Math.abs(event.clientX-1)>.5||Math.abs(event.clientY-1)>.5||!outside)return;
      trace.eventAt=now;trace.event=detail;sample('pointermove');clearTimeout(trace.timeout);
      trace.timeout=setTimeout(()=>{trace.error='rAF采样超时';finish()},2000);
      trace.frame=requestAnimationFrame(frame);
    };
    document.addEventListener('pointermove',out,true);
    trace.timeout=setTimeout(()=>{trace.error='目标外点pointermove未收到';finish()},5000);
    return true;
  })()`)
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1, button: 'none', buttons: 0 })
  await wait('window.appearanceHighlightTrace.done', 3000)
  const fadeTrace = await ev(`(()=>{const t=window.appearanceHighlightTrace;return{armedAt:t.armedAt,eventAt:t.eventAt,event:t.event,events:t.events,done:t.done,error:t.error,samples:t.samples}})()`)
  const samples = fadeTrace.samples
  await wait(`!window.appearanceMotionNode.dataset.liquidMotion`)
  await sleep(100)
  const exited = await state()
  await shot('appearance-highlight-exit')
  await check('白色高光边缘默认隐藏，仅真实鼠标悬停时显现', idle.opacity < .01 && hovered.opacity > .9 && hovered.lightX !== '' && hovered.lightY !== '')
  checks.at(-1).detail = { idle, hovered }
  const visible = samples.filter(s => s.opacity > .01)
  // pointermove和同帧首个rAF可处于performance.now的同一计时刻度；连续rAF仍须严格前进。
  await check('鼠标移出时白边平滑淡出，可见期间光位不跳回固定位置', !fadeTrace.error && fadeTrace.eventAt >= fadeTrace.armedAt && fadeTrace.event?.type === 'pointermove' && fadeTrace.event.isTrusted && samples[0]?.phase === 'pointermove' && visible.length >= 2 && samples.some(s => s.phase === 'raf' && s.opacity > .01 && s.opacity < hovered.opacity - .01) && samples.every((s, i) => i === 0 || (s.t >= samples[i - 1].t && (s.phase !== samples[i - 1].phase || s.t > samples[i - 1].t) && s.opacity <= samples[i - 1].opacity + .01)) && visible.every(s => s.background === hovered.background && s.lightX === hovered.lightX && s.lightY === hovered.lightY) && exited.opacity < .01)
  checks.at(-1).detail = { ...fadeTrace, hovered, exited }
  await writeFile(join(OUTPUT, 'appearance-highlight-trace.json'), JSON.stringify({ ...fadeTrace, hovered, exited }, null, 2))
  await check('大面板白边淡出独立收尾，始终无正文transform或will-change', exited.opacity < .01 && exited.transform === 'none' && exited.motion === null && await ev(`getComputedStyle(window.appearanceMotionNode).willChange==='auto'`))
  checks.at(-1).detail = exited
}

const checkControlContinuity = async () => {
  await movePointer({ x: 1, y: 1 })
  await ev(`[...document.querySelectorAll('[data-sidebar="menu-button"]')].find(e=>e.querySelector('span')?.textContent==='接口测试').click();true`)
  await wait(`location.hash==='#/apitest'&&document.querySelector('[data-testid="quick-open"]')`)
  await ev(`document.querySelector('[data-testid="quick-open"]').querySelector('button,[role="button"]').click();true`)
  await wait(`document.querySelector('#quick-body')&&document.querySelector('input[aria-label="请求名称"]')`)
  await sleep(300)
  await ev(`window.appearanceMotionNode=document.querySelector('#quick-body').closest('[data-slot="dialog-content"]');window.appearanceControlButton=[...window.appearanceMotionNode.querySelectorAll('button')].find(e=>e.textContent.trim()==='新标签');true`)
  const point = selector => ev(`(()=>{const e=${selector},r=e.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`)
  const panelState = () => ev(`(()=>{const e=window.appearanceMotionNode,s=getComputedStyle(e);return{motion:e.dataset.liquidMotion||null,x:e.style.getPropertyValue('--liquid-x'),y:e.style.getPropertyValue('--liquid-y'),transform:s.transform,hover:e.dataset.liquidHover||null}})()`)
  const outside = { x: 1, y: 1 }
  // 大面板只在进入时轻微回弹；穿越子控件不应重新踢动父面板。
  const direct = []
  for (const selector of ['window.appearanceControlButton', `document.querySelector('input[aria-label="请求名称"]')`, `document.querySelector('#quick-body')`]) {
    await movePointer(outside); await sleep(850)
    await movePointer(await point(selector)); await sleep(180)
    direct.push(await panelState())
  }
  await check('进入大面板时允许微回弹但不缩放字形', direct.every(s => s.motion === 'true' && s.transform === 'none' && !s.x && !s.y && s.hover === 'true'))
  checks.at(-1).detail = direct
  await movePointer(outside); await sleep(850)
  const blank = await ev(`(()=>{const r=window.appearanceMotionNode.getBoundingClientRect();return{x:r.left+r.width*.72,y:r.top+12}})()`)
  await movePointer(blank); await sleep(400)
  await wait(`window.appearanceMotionNode.dataset.liquidHover==='true'`)
  await ev(`(()=>{
    const e=window.appearanceMotionNode,read=()=>{const s=getComputedStyle(e),m=s.transform==='none'?null:new DOMMatrixReadOnly(s.transform);return{t:performance.now(),motion:e.dataset.liquidMotion||null,x:e.style.getPropertyValue('--liquid-x'),y:e.style.getPropertyValue('--liquid-y'),transform:s.transform,tx:parseFloat(e.style.getPropertyValue('--jelly-x'))||0,ty:parseFloat(e.style.getPropertyValue('--jelly-y'))||0,scale:m?.m11??1,lightX:s.getPropertyValue('--liquid-light-x').trim(),lightY:s.getPropertyValue('--liquid-light-y').trim()}};
    const t=window.appearanceControlTrace={read,frames:[],steps:[],added:[],removed:[],active:true,started:performance.now(),startReads:window.appearanceFixture.monitorReads,initialFilter:e.style.getPropertyValue('--liquid-refraction'),initialFilters:[...document.querySelectorAll('svg defs filter')].map(e=>e.id)};
    t.observer=new MutationObserver(records=>{for(const r of records)for(const [key,nodes]of[['added',r.addedNodes],['removed',r.removedNodes]])for(const n of nodes)if(n instanceof Element)for(const f of [...(n.matches('filter')?[n]:[]),...n.querySelectorAll('filter')])t[key].push(f.id)});t.observer.observe(document.body,{childList:true,subtree:true});
    const frame=()=>{if(!t.active)return;t.frames.push(read());t.frame=requestAnimationFrame(frame)};t.frame=requestAnimationFrame(frame);return true;
  })()`)
  for (const [name, selector] of [['button', 'window.appearanceControlButton'], ['input', `document.querySelector('input[aria-label="请求名称"]')`], ['textarea', `document.querySelector('#quick-body')`], ['blank', null], ['button-again', 'window.appearanceControlButton'], ['blank-again', null]]) {
    const p = selector ? await point(selector) : blank
    // monitor隐藏后按现行契约5秒读取，完整跨过一个周期再核后台仍读取。
    await movePointer(p); await sleep(930)
    await ev(`(()=>{const t=window.appearanceControlTrace,hit=document.elementFromPoint(${p.x},${p.y});t.steps.push({name:${JSON.stringify(name)},pointer:${JSON.stringify(p)},hit:{tag:hit?.tagName,label:hit?.getAttribute('aria-label')},...t.read()});return true})()`)
  }
  const trace = await ev(`(()=>{const t=window.appearanceControlTrace;t.active=false;cancelAnimationFrame(t.frame);t.observer.disconnect();return{duration:performance.now()-t.started,frames:t.frames,steps:t.steps,added:t.added,removed:t.removed,reads:window.appearanceFixture.monitorReads-t.startReads,initialFilter:t.initialFilter,finalFilter:window.appearanceMotionNode.style.getPropertyValue('--liquid-refraction'),initialFilters:t.initialFilters,finalFilters:[...document.querySelectorAll('svg defs filter')].map(e=>e.id)}})()`)
  trace.maxTranslationJump = Math.max(...trace.frames.slice(1).map((s, i) => Math.hypot(s.tx - trace.frames[i].tx, s.ty - trace.frames[i].ty)))
  trace.maxScaleJump = Math.max(...trace.frames.slice(1).map((s, i) => Math.abs(s.scale - trace.frames[i].scale)))
  await writeFile(join(OUTPUT, 'appearance-control-continuity-trace.json'), JSON.stringify(trace, null, 2))
  await check('穿越控件不缩放父面板字形，父面板保持同一渲染节点', trace.frames.length > 30 && trace.frames.every(s => s.motion === 'true' && s.transform === 'none' && !s.x && !s.y) && trace.steps.every(s => s.motion === 'true' && s.transform === 'none'))
  checks.at(-1).detail = { frameCount: trace.frames.length, steps: trace.steps }
  await check('控件穿越无位置/缩放跃迁，返回空白不额外重新弹入', trace.maxTranslationJump < 1.5 && trace.maxScaleJump < .01 && trace.frames.filter(s=>s.t-trace.frames[0].t>1600).every(s=>s.tx===0&&s.ty===0))
  checks.at(-1).detail = { maxTranslationJump: trace.maxTranslationJump, maxScaleJump: trace.maxScaleJump }
  await check('控件穿越复用父面板材质，子控件按需建层且后台监测继续', trace.initialFilter === trace.finalFilter && !trace.removed.some(id=>trace.initialFilter.includes('#'+id)) && trace.duration >= 5500 && trace.reads >= 1)
  checks.at(-1).detail = { added: trace.added, removed: trace.removed, reads: trace.reads, duration: trace.duration }
  await shot('appearance-control-path')
  // 只使用不会发送业务请求的真实控件：文本输入和新增本地草稿标签。
  await click('input[aria-label="请求名称"]')
  await send('Input.insertText', { text: '控件穿越输入验证' })
  await check('玻璃窗口内真实点击和键盘输入仍正常聚焦编辑', `document.activeElement===document.querySelector('input[aria-label="请求名称"]')&&document.querySelector('input[aria-label="请求名称"]').value==='控件穿越输入验证'`)
  const tabs = await ev(`document.querySelectorAll('[role="tablist"][aria-label="请求标签"] [role="tab"]').length`)
  const buttonPoint = await point('window.appearanceControlButton')
  for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...buttonPoint })
  await wait(`document.querySelectorAll('[role="tablist"][aria-label="请求标签"] [role="tab"]').length===${tabs + 1}`)
  await check('玻璃窗口内真实点击新标签按钮正常执行且保留原草稿', `document.querySelectorAll('[role="tablist"][aria-label="请求标签"] [role="tab"]').length===${tabs + 1}&&document.querySelector('[role="tablist"][aria-label="请求标签"]').textContent.includes('控件穿越输入验证')`)
  await wait(`!document.querySelector('[data-slot="dialog-content"][data-state="closed"]')`)
  await ev(`window.appearanceMotionNode=document.querySelector('[data-slot="dialog-content"][data-state="open"] #quick-body').closest('[data-slot="dialog-content"]');true`)
  // 真实起拖经过输入框也不应启动大面板形变或留下按下姿态。
  await movePointer(outside); await sleep(1000)
  const dragStart = await ev(`(()=>{const r=window.appearanceMotionNode.getBoundingClientRect();return{x:r.left+r.width*.72,y:r.top+12}})()`)
  await movePointer(dragStart)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...dragStart })
  await movePointer({ x: dragStart.x + 45, y: dragStart.y + 25 }, true)
  const inputPoint = await point(`document.querySelector('input[aria-label="请求名称"]')`)
  await movePointer(inputPoint, true)
  const onControl = await panelState()
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, ...inputPoint })
  await movePointer(outside)
  await wait(`!window.appearanceMotionNode.dataset.liquidMotion`)
  const released = await panelState()
  await check('空白触碰与控件操作不缩放文字，离开后微回弹清理', onControl.motion === 'true' && onControl.transform === 'none' && released.motion === null && released.transform === 'none' && !released.x && !released.y)
  checks.at(-1).detail = { onControl, released }
  await movePointer(outside); await sleep(250)
}

const checkBackgroundUpload = async () => {
  const fileInput = '[data-testid="appearance-background-input"]'
  const preview = `${dlg}?.querySelector('[data-testid="appearance-background-preview"]')`
  const background = `document.documentElement.style.getPropertyValue('--page-background-image')`
  const values = await ev(`({png:window.appearanceFixture.synthetic.png,jpeg:window.appearanceFixture.synthetic.jpeg,pngHash:window.appearanceFixture.synthetic.pngMeta.sha256,jpegHash:window.appearanceFixture.synthetic.jpegMeta.sha256})`)
  const imageFiles = { png: join(OUTPUT, 'fixture-background.png'), jpeg: join(OUTPUT, 'fixture-background.jpg'), corrupt: join(OUTPUT, 'fixture-corrupt.png'), svg: join(OUTPUT, 'fixture-disallowed.svg'), oversized: join(OUTPUT, 'fixture-oversized.png'), wide: join(OUTPUT, 'fixture-too-wide.png') }
  await writeFile(imageFiles.png, Buffer.from(values.png.split(',')[1], 'base64'))
  await writeFile(imageFiles.jpeg, Buffer.from(values.jpeg.split(',')[1], 'base64'))
  await writeFile(imageFiles.corrupt, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]))
  await writeFile(imageFiles.svg, '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2"/></svg>')
  await writeFile(imageFiles.oversized, Buffer.alloc(5 * 1024 * 1024 + 1))
  const wide = await ev(`(()=>{const c=document.createElement('canvas');c.width=9000;c.height=1;return c.toDataURL('image/png')})()`)
  await writeFile(imageFiles.wide, Buffer.from(wide.split(',')[1], 'base64'))
  const upload = async path => {
    await wait(`${dlg}&&${dlg}.querySelector(${JSON.stringify(fileInput)})&&!${dlg}.querySelector('fieldset').disabled`)
    const { root } = await send('DOM.getDocument', { depth: 0 })
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: fileInput })
    if (!nodeId) throw Error('missing background input')
    await send('DOM.setFileInputFiles', { nodeId, files: [path] }); await frames()
  }
  const readyImage = () => wait(`${preview}?.complete&&${preview}?.naturalWidth>0&&!(${button('保存外观')}).disabled`)
  const closeImage = async () => { await close(); await sleep(200) }
  const snapshot = () => ev(`({saved:window.appearanceFixture.saved.background,puts:window.appearanceFixture.puts,background:${background}})`)
  const baseline = await snapshot()
  await check('材质预设及普通保存没有意外删除测试合成背景图', baseline.saved?.sha256 === values.pngHash)
  await open(); await upload(imageFiles.png); await readyImage()
  const pngPreview = await ev(`${preview}.getAttribute('src')`)
  await check('真实选择本地PNG只生成Blob预览，保存前不写接口或改持久图片', `(${preview}.getAttribute('src')).startsWith('blob:')&&${background}.includes(${JSON.stringify(pngPreview)})&&window.appearanceFixture.puts===${baseline.puts}&&window.appearanceFixture.saved.background.sha256===${JSON.stringify(values.pngHash)}`)
  await shot('appearance-upload-png-preview')
  await pressEscape(); await wait(`!${dlg}`); await sleep(200)
  await check('取消选图恢复原已保存背景与元数据，没有持久写入', `!${background}.includes('blob:')&&${background}.includes(${JSON.stringify(values.pngHash)})&&window.appearanceFixture.puts===${baseline.puts}&&window.appearanceFixture.saved.background.sha256===${JSON.stringify(values.pngHash)}`)
  await open(); await upload(imageFiles.jpeg); await readyImage()
  await clickText('保存外观'); await wait(`!${dlg}&&window.appearanceFixture.saved.background?.sha256===${JSON.stringify(values.jpegHash)}`)
  await check('JPEG保存以同一CAS提交设置与REPLACE，保存后页面切回哈希图片地址', `window.appearanceFixture.submitted.at(-1).background.action==='REPLACE'&&window.appearanceFixture.submitted.at(-1).background.dataUrl.startsWith('data:image/jpeg;base64,')&&window.appearanceFixture.saved.background.contentType==='image/jpeg'&&${background}.includes(${JSON.stringify(values.jpegHash)})&&!${background}.includes('blob:')`)
  await open(); await readyImage()
  await check('重新打开外观正确读取已存JPEG缩略图，选择器可再次更换', `${preview}.getAttribute('src').includes(${JSON.stringify(values.jpegHash)})&&${preview}.naturalWidth===640&&!!(${button('更换图片')})`)
  await closeImage(); await reloadFixture()
  await wait(`window.appearanceFixture?.reads>0&&${background}.includes(${JSON.stringify(values.jpegHash)})`)
  await open(); await readyImage()
  await check('刷新后从持久快照恢复图片元数据并取回正确图片内容', `window.appearanceFixture.saved.background.sha256===${JSON.stringify(values.jpegHash)}&&${preview}.naturalWidth===640&&${preview}.naturalHeight===400`)
  const beforeReduced = await snapshot()
  await clickText('减少特效')
  await check('减少特效只暂时隐藏背景，草稿缩略图与已存图片仍保留', `getComputedStyle(document.body).backgroundImage==='none'&&${preview}.getAttribute('src').includes(${JSON.stringify(values.jpegHash)})&&window.appearanceFixture.saved.background.sha256===${JSON.stringify(values.jpegHash)}&&window.appearanceFixture.puts===${beforeReduced.puts}`)
  await clickText('更通透')
  await check('关闭减少特效后恢复同一背景，没有重新上传或删除图片', `document.documentElement.dataset.reducedEffects==='false'&&getComputedStyle(document.body).backgroundImage.includes(${JSON.stringify(values.jpegHash)})&&window.appearanceFixture.puts===${beforeReduced.puts}`)
  await closeImage(); await open()
  await clickText('移除图片')
  await check('移除图片先本地预览无图，取消仍可恢复已存背景', `!${preview}&&!${background}.includes('url(')&&window.appearanceFixture.saved.background.sha256===${JSON.stringify(values.jpegHash)}`)
  await closeImage(); await open(); await readyImage()
  const invalidBefore = await snapshot(), invalid = []
  for (const [type, expected] of [['svg', 'PNG'], ['oversized', '5 MiB'], ['corrupt', '无法读取图片'], ['wide', '8192']]) {
    await upload(imageFiles[type])
    await wait(`${dlg}?.querySelector('[role="alert"]')?.textContent.includes(${JSON.stringify(expected)})`)
    invalid.push(await ev(`({type:${JSON.stringify(type)},error:${dlg}.querySelector('[role="alert"]').textContent,src:${preview}?.getAttribute('src'),background:${background},saved:window.appearanceFixture.saved.background.sha256,puts:window.appearanceFixture.puts})`))
  }
  await check('非图片/超过5MiB/损坏PNG/超宽图片均报错且保留原图与全部持久数据', invalid.every(x => x.src.includes(values.jpegHash) && x.background === invalidBefore.background && x.saved === values.jpegHash && x.puts === invalidBefore.puts))
  checks.at(-1).detail = invalid
  await closeImage(); await open()
  await ev('window.appearanceFixture.holdImageLoads=true')
  await upload(imageFiles.png); await wait('window.appearanceFixture.imageGates.length>0')
  await check('图片解码等待期间禁止保存，同时允许取消关闭', `(${button('保存外观')}).disabled&&!(${button('取消')}).disabled`)
  await closeImage(); await ev('window.appearanceFixture.releaseImages()'); await sleep(250)
  await check('关闭后迟到的图片解码不会重开弹窗或覆盖已保存背景', `!${dlg}&&!${background}.includes('blob:')&&${background}.includes(${JSON.stringify(values.jpegHash)})&&window.appearanceFixture.saved.background.sha256===${JSON.stringify(values.jpegHash)}`)
  await open(); await ev('window.appearanceFixture.holdImageLoads=true')
  await upload(imageFiles.png); await wait('window.appearanceFixture.imageGates.length>0')
  await ev('window.appearanceFixture.holdImageLoads=false')
  await upload(imageFiles.jpeg); await readyImage()
  const latestUrl = await ev(`${preview}.getAttribute('src')`)
  await ev('window.appearanceFixture.releaseImages()'); await sleep(250)
  await check('连续换图时旧解码晚到不能覆盖后选择的图片草稿', `${preview}.getAttribute('src')===${JSON.stringify(latestUrl)}&&${background}.includes(${JSON.stringify(latestUrl)})&&!${dlg}.querySelector('[role="alert"]')`)
  await closeImage(); await open(); await upload(imageFiles.png); await readyImage()
  const failedPreview = await ev(`${preview}.getAttribute('src')`), old = await snapshot()
  await ev(`window.appearanceFixture.saveMode='500'`); await clickText('保存外观')
  await wait(`${dlg}?.querySelector('[role="alert"]')?.textContent.includes('MOCK_APPEARANCE_SAVE_FAILED')`)
  await check('图片保存500保留本地草稿和预览，原持久图片及版本不被替换', `${preview}.getAttribute('src')===${JSON.stringify(failedPreview)}&&${background}.includes(${JSON.stringify(failedPreview)})&&window.appearanceFixture.saved.background.sha256===${JSON.stringify(old.saved.sha256)}&&!(${button('保存外观')}).disabled`)
  await ev(`window.appearanceFixture.saveMode='normal';window.appearanceFixture.external({accent:'#334455'})`)
  await clickText('保存外观')
  await wait(`${dlg}?.querySelector('[role="alert"]')?.textContent.includes('MOCK_APPEARANCE_CONFLICT')`)
  await check('图片CAS409不覆盖持久原图且保留待保存图片供用户处理', `${preview}.getAttribute('src')===${JSON.stringify(failedPreview)}&&${background}.includes(${JSON.stringify(failedPreview)})&&window.appearanceFixture.saved.background.sha256===${JSON.stringify(values.jpegHash)}`)
  await clickText('重新加载已保存外观'); await readyImage()
  await wait(`${preview}.getAttribute('src').includes(${JSON.stringify(values.jpegHash)})`)
  await check('冲突重新读取同步原图并丢弃过期Blob草稿，关闭后仍为正本图片', `!${preview}.getAttribute('src').startsWith('blob:')&&${background}.includes(${JSON.stringify(values.jpegHash)})`)
  await closeImage(); await open(); await clickText('移除图片'); await clickText('保存外观')
  await wait(`!${dlg}&&window.appearanceFixture.saved.background===null`)
  await check('保存移除发送REMOVE并清除持久图片，渐变外观仍可使用', `window.appearanceFixture.submitted.at(-1).background.action==='REMOVE'&&!${background}.includes('url(')&&window.appearanceFixture.saved.background===null`)
  await reloadFixture(); await wait(`window.appearanceFixture?.reads>0&&document.querySelector('button[aria-label="外观设置"]')`)
  await open()
  await check('移除并刷新后保持默认无图，不请求已删除图片地址', `!${preview}&&${dlg}.querySelector('[data-testid="appearance-background-empty"]')&&window.appearanceFixture.saved.background===null&&window.appearanceFixture.imageReads.length===0&&!getComputedStyle(document.body).backgroundImage.includes('url(')`)
  await shot('appearance-background-removed')
  await closeImage()
}

const fixture = String.raw`(()=>{
  const defaults={schemaVersion:1,mode:'dark',backgroundA:'#93c5fd',backgroundB:'#f9a8d4',accent:'#2563eb',surfaceOpacity:62,blur:20,radius:24,shadow:45,reducedEffects:false};
  const clone=x=>JSON.parse(JSON.stringify(x));
  const f=window.appearanceFixture={loadToken:crypto.randomUUID(),saved:JSON.parse(sessionStorage.getItem('__appearance_saved')||'null')||{revision:7,configured:true,settings:defaults,background:null},reads:0,puts:0,requests:[],unexpected:[],submitted:[],saveMode:'normal',holdGet:sessionStorage.getItem('__appearance_hold_get')==='true',holdPut:false,getGates:[],putGates:[],monitorReads:0,monitorIndex:8,baseTime:Date.now()-2000,workspaces:{},images:JSON.parse(sessionStorage.getItem('__appearance_images')||'{}'),imageReads:[],holdImageLoads:false,imageGates:[]};
  const persist=()=>sessionStorage.setItem('__appearance_saved',JSON.stringify(f.saved));
  f.external=value=>{f.saved={...f.saved,revision:f.saved.revision+1,configured:true,settings:{...f.saved.settings,...value}};persist()};
  f.imageHash=async dataUrl=>{const bytes=Uint8Array.from(atob(dataUrl.split(',')[1]),x=>x.charCodeAt(0));return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('')};
  f.storeImage=async dataUrl=>{const sha256=await f.imageHash(dataUrl),contentType=dataUrl.match(/^data:([^;]+);/)[1];f.images[sha256]={contentType,base64:dataUrl.split(',')[1]};sessionStorage.setItem('__appearance_images',JSON.stringify(f.images));return{sha256,contentType}};
  f.ready=(async()=>{const c=document.createElement('canvas');c.width=640;c.height=400;const x=c.getContext('2d'),g=x.createLinearGradient(0,0,640,400);g.addColorStop(0,'#164e63');g.addColorStop(.5,'#89c2b2');g.addColorStop(1,'#f1c88a');x.fillStyle=g;x.fillRect(0,0,640,400);x.fillStyle='#f8fafc';for(let i=0;i<9;i++)x.fillRect(i*83,40+i*29,27,160);const png=c.toDataURL('image/png');x.fillStyle='#11283f';x.fillRect(220,150,160,90);const jpeg=c.toDataURL('image/jpeg',.9);f.synthetic={png,jpeg,pngMeta:await f.storeImage(png),jpegMeta:await f.storeImage(jpeg)}})();
  f.seedVisualImage=async()=>{await f.ready;f.saved.background=f.synthetic.pngMeta;persist()};
  f.imageResponse=hash=>{f.imageReads.push(hash);const image=f.saved.background?.sha256===hash&&f.images[hash];return image?{status:200,contentType:image.contentType,base64:image.base64}:{status:404,contentType:'text/plain',base64:btoa('FIXTURE_IMAGE_NOT_FOUND')}};
  const imageSrc=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src');Object.defineProperty(HTMLImageElement.prototype,'src',{...imageSrc,set(value){if(f.holdImageLoads&&String(value).startsWith('blob:')){const image=this;f.imageGates.push(()=>imageSrc.set.call(image,value));return}imageSrc.set.call(this,value)}});
  f.releaseImages=()=>{f.holdImageLoads=false;f.imageGates.splice(0).forEach(resolve=>resolve())};
  f.releaseGets=()=>{f.holdGet=false;sessionStorage.removeItem('__appearance_hold_get');f.getGates.splice(0).forEach(resolve=>resolve())};
  f.releasePuts=()=>{f.holdPut=false;f.putGates.splice(0).forEach(resolve=>resolve())};
  const reply=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});
  const sample=index=>({index,sample:{tsMillis:f.baseTime+index*250,pssKb:(256+index)*1024,rssKb:(512+index)*1024,cpuPercent:80+index,cpuCores:8,threadCount:30,wsThreadCount:2,netConnections:3,javaHeapKb:16*1024,nativeHeapKb:64*1024,graphicsKb:32*1024,codeKb:8*1024,privateOtherKb:16*1024,systemKb:24*1024,quality:{intervalMs:250,offsetMs:index*250,durationMs:100,sources:{cpu:{status:'OK',source:'MOCK'},pss:{status:'OK',source:'MOCK'}}}}});
  window.fetch=async(input,init)=>{
    const url=new URL(typeof input==='string'?input:input.url,location.href),p=url.pathname,m=(init?.method||'GET').toUpperCase();
    f.requests.push({p,m});
    if(url.origin!==location.origin||!p.startsWith('/api/')){f.unexpected.push({p,m});throw Error('FIXTURE_BLOCKED_EXTERNAL_OR_NON_API')}
    if(p==='/api/appearance'&&m==='GET'){
      f.reads++;await f.ready;const snapshot=clone(f.saved);
      if(f.holdGet)await new Promise(resolve=>f.getGates.push(resolve));
      return reply(snapshot);
    }
    if(p==='/api/appearance'&&m==='PUT'){
      f.puts++;const body=JSON.parse(init.body||'{}');f.submitted.push(clone(body));
      if(f.holdPut)await new Promise(resolve=>f.putGates.push(resolve));
      if(f.saveMode==='500')return reply({message:'MOCK_APPEARANCE_SAVE_FAILED'},500);
      if(body.expectedRevision!==f.saved.revision)return reply({message:'MOCK_APPEARANCE_CONFLICT：已被另一个窗口修改，请重新加载'},409);
      let background=f.saved.background||null;
      if(body.background?.action==='REPLACE')background=await f.storeImage(body.background.dataUrl);
      else if(body.background?.action==='REMOVE')background=null;
      f.saved={revision:f.saved.revision+1,configured:true,settings:clone(body.settings),background};persist();return reply(clone(f.saved));
    }
    if(p==='/api/appearance/background'&&m==='GET'){await f.ready;const r=f.imageResponse(url.searchParams.get('sha256'));return new Response(Uint8Array.from(atob(r.base64),x=>x.charCodeAt(0)),{status:r.status,headers:{'Content-Type':r.contentType,'Cache-Control':'no-store'}})}
    if(/^\/api\/apitest\/workspaces\/[0-9a-f-]{36}$/.test(p)){
      const id=p.split('/').at(-1),stored=f.workspaces[id]||{id,revision:0,content:null,updatedAt:null};
      if(m==='GET')return reply(stored);
      if(m==='PUT'){const body=JSON.parse(init.body||'{}');if(body.expectedRevision!==stored.revision)return reply({message:'MOCK_WORKSPACE_CONFLICT'},409);f.workspaces[id]={id,revision:stored.revision+1,content:body.content,updatedAt:new Date().toISOString()};return reply(f.workspaces[id])}
    }
    if(m!=='GET'){f.unexpected.push({p,m});return reply({message:'FIXTURE_REJECTS_NON_APPEARANCE_OR_DRAFT_WRITE'},409)}
    if(p==='/api/meta')return reply({name:'sud-panel',version:'appearance-isolated'});
    if(p==='/api/devices')return reply([{serial:'MOCK-APPEARANCE-DEVICE',model:'Fixture Device',status:'device'}]);
    if(p==='/api/monitor'){
      f.monitorReads++;f.monitorIndex++;
      return reply({sessionId:'appearance-running-monitor',status:'RUNNING',device:'MOCK-APPEARANCE-DEVICE',packageName:'com.example.appearance',pid:12345,sampleIntervalMs:250,startedAt:new Date(f.baseTime).toISOString(),updatedAt:new Date().toISOString(),message:'MOCK_RUNNING',recordSampleCount:f.monitorIndex,recordStartedAt:new Date(f.baseTime).toISOString(),recordDurationMs:f.monitorIndex*250,recordCapacity:120000,liveSampling:{streamId:'appearance-running-monitor',state:'SAMPLING',sampleIntervalMs:250,capacity:300,totalSamples:f.monitorIndex,evictedSamples:0,samples:Array.from({length:8},(_,i)=>sample(f.monitorIndex-8+i))}});
    }
    if(p==='/api/monitor/options')return reply({defaultPackage:'com.example.appearance',packages:['com.example.appearance']});
    if(p==='/api/monitor/records')return reply({records:[],total:0,offset:0,limit:20});
    if(p==='/api/apitest/envs')return reply([{id:1,name:'Mock Environment',isDefault:true,sortOrder:0}]);
    if(p==='/api/apitest/sign')return reply({enabled:false,appId:null,nonce:null,mgId:null,secretSaved:false,ready:false});
    if(p==='/api/apitest/vars')return reply({base:[{name:'base',value:'https://example.invalid'}],header:[],body:[]});
    if(p==='/api/apitest/capabilities')return reply({methods:['GET','POST'],bodyTypes:['NONE','JSON','RAW'],authTypes:['NONE','INHERIT'],systemVariables:[],assertionOps:[],extractorSources:[]});
    if(p==='/api/apitest/case-groups/ungrouped-environment')return reply({envId:null});
    if(['/api/apitest/case-groups','/api/apitest/codes','/api/apitest/codes/scopes','/api/apitest/scenarios','/api/apitest/execs/recent'].includes(p))return reply([]);
    if(['/api/perf/button-groups','/api/perf/games','/api/perf/runs','/api/perf/runs/active','/api/apitest/cases','/api/apitest/batches','/api/runs','/api/points','/api/configs'].includes(p))return reply([]);
    if(p==='/api/perf/runs/page')return reply({items:[],hasMore:false,nextCursor:null});
    if(p==='/api/perf/ai-room'||p==='/api/perf/options')return reply({});
    f.unexpected.push({p,m});return reply({message:'UNHANDLED_FIXTURE '+p},404);
  };
  window.WebSocket=class{constructor(){f.unexpected.push({p:'WebSocket',m:'CONNECT'});throw Error('FIXTURE_BLOCKED_WEBSOCKET')}};
  window.EventSource=class{constructor(){f.unexpected.push({p:'EventSource',m:'CONNECT'});throw Error('FIXTURE_BLOCKED_EVENTSOURCE')}};
  window.addEventListener('unhandledrejection',event=>f.unexpected.push({p:'unhandledrejection',m:String(event.reason)}));
})()`

try {
  await send('Page.enable')
  await send('Runtime.enable')
  // headed GPU新窗口也必须激活本测试target，避免原生窗口焦点/旧指针回位打断短动画采样。
  await send('Page.bringToFront')
  await send('Network.enable')
  await send('Network.setCacheDisabled', { cacheDisabled: true })
  await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1080, deviceScaleFactor: 1, mobile: false })
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] })
  scriptId = (await send('Page.addScriptToEvaluateOnNewDocument', { source: fixture })).identifier
  await send('Page.navigate', { url: APP + '#/monitor' })
  await wait(`window.appearanceFixture?.reads>0&&document.querySelector('[data-testid="monitor-live-monitor"]')?.getAttribute('data-live-stream')==='appearance-running-monitor'&&document.querySelector('[data-testid="monitor-live-cpu-chart"] .recharts-line-curve')`)
  await ev(`window.appearanceMotionNode=document.querySelector('[data-testid="monitor-page"] [data-slot="card"]');true`)
  if (process.env.SP_APPEARANCE_MOTION_TIMING_ONLY === '1') {
    await ev('window.appearanceFixture.seedVisualImage()')
    await reloadFixture()
    await wait(`window.appearanceFixture?.reads>0&&document.querySelector('[data-testid="monitor-live-monitor"]')?.getAttribute('data-live-stream')==='appearance-running-monitor'&&document.querySelector('[data-testid="monitor-live-cpu-chart"] .recharts-line-curve')&&getComputedStyle(document.body).backgroundImage.includes('url(')`)
    await ev(`window.appearanceMotionNode=document.querySelector('[data-testid="monitor-page"] [data-slot="card"]');true`)
    await checkLiveMaterialStability()
    await checkHighlightLifecycle()
  } else if (process.env.SP_APPEARANCE_POINTER_ONLY === '1') {
    await checkControlContinuity()
    await checkHighlightLifecycle()
  } else {
  await check('首次默认外观不带图片，页面只显示渐变背景', `window.appearanceFixture.saved.background==null&&!getComputedStyle(document.body).backgroundImage.includes('url(')`)
  const staticAssets = await readdir(new URL('../../src/main/resources/static/assets/', import.meta.url))
  await check('交付前端产物和浏览器资源均不再包含默认动漫背景引用', !staticAssets.some(name => /alpine-anime|anime-landscape/.test(name)) && !resources.some(url => /alpine-anime|anime-landscape/.test(url)))
  // 视觉用例自行提供合成图，不依赖用户图或已移除的产品默认素材。
  await ev('window.appearanceFixture.seedVisualImage()')
  await reloadFixture()
  await wait(`window.appearanceFixture?.reads>0&&document.querySelector('[data-testid="monitor-live-monitor"]')?.getAttribute('data-live-stream')==='appearance-running-monitor'&&document.querySelector('[data-testid="monitor-live-cpu-chart"] .recharts-line-curve')&&getComputedStyle(document.body).backgroundImage.includes('url(')`)
  await ev(`window.appearanceMotionNode=document.querySelector('[data-testid="monitor-page"] [data-slot="card"]');true`)
  const motionPoint = await ev(`(()=>{const r=window.appearanceMotionNode.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+10}})()`)
  await movePointer(motionPoint)
  await wait(`window.appearanceMotionNode.dataset.liquidHover==='true'`)
  await sleep(180)
  await check('真实pointermove保留折射并仅作清晰微位移，材质有效且采用sRGB', `(()=>{const e=window.appearanceMotionNode,s=getComputedStyle(e),a=getComputedStyle(e,'::after'),id=e.style.getPropertyValue('--liquid-refraction').match(/#([^"\\)]+)/)?.[1],f=id&&document.getElementById(id);return s.transform==='none'&&s.scale==='none'&&s.filter==='none'&&s.backdropFilter==='none'&&e.dataset.liquidScene==='true'&&e.dataset.liquidMotion==='true'&&Math.abs(parseFloat(e.style.getPropertyValue('--jelly-y'))||0)<=2&&!!f?.querySelector('feImage')&&!!f?.querySelector('feDisplacementMap')&&!f?.querySelector('feTurbulence')&&getComputedStyle(f).colorInterpolationFilters.toLowerCase()==='srgb'&&a.filter.includes(id)&&a.filter.includes('blur(')&&a.backdropFilter==='none'&&parseFloat(s.opacity)>0})()`)
  const normals = await ev(`(async()=>{const e=window.appearanceMotionNode,id=e.style.getPropertyValue('--liquid-refraction').match(/#([^"\\)]+)/)?.[1],f=document.getElementById(id),source=f.querySelector('feImage').getAttribute('href'),image=new Image();image.src=source;await image.decode();const c=new OffscreenCanvas(image.naturalWidth,image.naturalHeight),ctx=c.getContext('2d');ctx.drawImage(image,0,0);const w=c.width,h=c.height,dx=Math.max(1,Math.round(9*w/e.clientWidth)),dy=Math.max(1,Math.round(9*h/e.clientHeight)),p=(x,y)=>[...ctx.getImageData(x,y,1,1).data];return{png:source.startsWith('data:image/png;base64,'),width:w,height:h,center:p(Math.floor(w/2),Math.floor(h/2)),left:p(dx,Math.floor(h/2)),right:p(w-1-dx,Math.floor(h/2)),top:p(Math.floor(w/2),dy),bottom:p(Math.floor(w/2),h-1-dy)}})()`)
  await check('边缘PNG可真实解码，中心中性且四边法线方向正确', normals.png && normals.width > 100 && normals.height > 100 && normals.center.join(',') === '128,128,0,255' && normals.left[0] < 128 && normals.right[0] > 128 && normals.top[1] < 128 && normals.bottom[1] > 128 && [normals.left, normals.right, normals.top, normals.bottom].every(p => p[2] >= 200 && p[3] === 255))
  checks.at(-1).detail = normals
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...motionPoint })
  await movePointer({ x: motionPoint.x + 90, y: motionPoint.y + 45 }, true)
  await sleep(180)
  await check('空白区域触碰仅轻微回弹，不改变采样控制状态', `(()=>{const e=window.appearanceMotionNode;return e.dataset.liquidMotion==='true'&&getComputedStyle(e).transform==='none'&&getComputedStyle(e).scale==='none'&&Math.abs(parseFloat(e.style.getPropertyValue('--jelly-y'))||0)<=2&&document.querySelector('[data-testid="monitor-state"]').textContent.includes('监测中')&&window.appearanceFixture.requests.every(x=>x.m==='GET')})()`)
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: motionPoint.x + 90, y: motionPoint.y + 45 })
  await movePointer({ x: 1, y: 1 })
  await wait(`!window.appearanceMotionNode.dataset.liquidMotion`, 5000)
  await check('松开后弹簧回归并清理transform变量，不累积will-change', `!window.appearanceMotionNode.style.getPropertyValue('--liquid-x')&&!window.appearanceMotionNode.style.getPropertyValue('--liquid-scale')&&getComputedStyle(window.appearanceMotionNode).transform==='none'&&getComputedStyle(window.appearanceMotionNode).willChange==='auto'`)
  await checkForegroundSampling()
  await checkLiveMaterialStability()
  await checkHighlightLifecycle()
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-reduced-motion', value: 'reduce' }] })
  await movePointer(motionPoint); await sleep(100)
  await check('系统减少动态效果时真实hover不启动JS形变', `!window.appearanceMotionNode.dataset.liquidMotion&&getComputedStyle(window.appearanceMotionNode).transform==='none'`)
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-reduced-motion', value: 'no-preference' }] })
  await movePointer({ x: 1, y: 1 })
  await open()
  const baseline = await ev(cssSnapshot)
  await check('读取 SQLite 正本外观后显示已保存深色，表单可调整', `document.documentElement.classList.contains('dark')&&(${button('深色')}).getAttribute('aria-pressed')==='true'&&window.appearanceFixture.puts===0`)
  await check('外观弹窗由 Portal 渲染且在桌面视口居中', `(()=>{const e=${dlg},r=e.getBoundingClientRect();return !document.getElementById('root').contains(e)&&Math.abs((r.left+r.right)/2-innerWidth/2)<3&&Math.abs((r.top+r.bottom)/2-innerHeight/2)<3})()`)
  // 节点引用留在页面内供身份断言，CDP returnByValue 只接收简单结果，避免序列化 DOM 引用链。
  await ev(`window.appearanceMonitorNode=document.querySelector('[data-testid="monitor-live-monitor"]');window.appearanceCpuNode=document.querySelector('[data-testid="monitor-live-cpu-chart"]');true`)
  // 系统减动恢复会重建可见材质；先取得有效旧owner，不能把解码中的空值当基线。
  await wait(`window.appearanceMotionNode.style.getPropertyValue('--liquid-refraction').includes('#')`)
  const previousRadiusFilter = await ev(`window.appearanceMotionNode.style.getPropertyValue('--liquid-refraction')`)
  await clickText('浅色')
  await fill('背景主色', '#ffbb33'); await fill('背景辅色', '#22ccaa'); await fill('强调色', '#ffffff')
  await fill('面板不透明度', 35); await fill('模糊强度', 24); await fill('卡片圆角', 28); await fill('阴影强度', 100)
  await check('三颜色与四滑块即时预览，强调色自动校正且未保存', `(()=>{const r=document.documentElement,s=r.style;return !r.classList.contains('dark')&&s.getPropertyValue('--page-color-a')==='#ffbb33'&&s.getPropertyValue('--page-color-b')==='#22ccaa'&&s.getPropertyValue('--primary')!=='#ffffff'&&s.getPropertyValue('--surface-opacity')==='0.35'&&s.getPropertyValue('--glass-blur')==='24px'&&s.getPropertyValue('--glass-radius')==='28px'&&s.getPropertyValue('--surface-shadow-alpha')==='0.2'&&window.appearanceFixture.puts===0})()`)
  // 几何和完整owner关系连续250ms不变才收样；等待与最终取样在同一浏览器任务内，
  // 不能在两个CDP往返之间把下一轮Image.decode中的临时defs误判为永久孤儿。
  const radiusMaterial = await ev(`new Promise(resolve=>{
    const started=performance.now(),previous=${JSON.stringify(previousRadiusFilter)},oldId=previous.match(/#([^"\\)]+)/)?.[1];
    let signature='',quietSince=null;
    const sample=()=>{
      const e=window.appearanceMotionNode,owners=[...document.querySelectorAll('[style]')].filter(e=>e.style.getPropertyValue('--liquid-refraction'));
      const surfaces=[...document.querySelectorAll('[data-slot="card"],[data-slot="dialog-content"],[data-slot="select-content"]')].filter(${materialVisible});
      const filters=[...document.querySelectorAll('svg defs filter')].map(f=>({id:f.id,owners:owners.filter(e=>e.style.getPropertyValue('--liquid-refraction').includes('#'+f.id+'"')).map(e=>({slot:e.dataset.slot||null,role:e.getAttribute('role'),option:e.dataset.liquidOptionGlass||null,connected:e.isConnected}))}));
      const geometry=[...new Set([...surfaces,...owners])].map(node=>{const r=node.getBoundingClientRect(),s=getComputedStyle(node);return{slot:node.dataset.slot||null,option:node.dataset.liquidOptionGlass||null,filter:node.style.getPropertyValue('--liquid-refraction'),rect:[r.x,r.y,r.width,r.height],radius:s.borderRadius}});
      const current=e.style.getPropertyValue('--liquid-refraction'),currentId=current.match(/#([^"\\)]+)/)?.[1];
      return{radius:getComputedStyle(e).borderTopLeftRadius,previous,current,oldReleased:!!oldId&&!document.getElementById(oldId),currentFilterExists:!!currentId&&!!document.getElementById(currentId),surfaces:surfaces.length,filters,geometry};
    };
    const tick=now=>{
      const material=sample(),valid=material.radius==='28px'&&material.current!==previous&&material.oldReleased&&material.currentFilterExists&&material.filters.every(f=>f.owners.length===1&&f.owners[0].connected&&(f.owners[0].option==='true'||['card','dialog-content','select-content'].includes(f.owners[0].slot)))&&material.filters.filter(f=>f.owners[0]?.option!=='true').length===material.surfaces;
      const next=JSON.stringify(material);if(!valid||next!==signature){signature=next;quietSince=valid?now:null}
      const stableMs=quietSince===null?0:now-quietSince;
      if(valid&&stableMs>=250||now-started>=12000){resolve({...material,settled:valid&&stableMs>=250,stableMs,requiredStableMs:250,elapsedMs:now-started});return}
      requestAnimationFrame(tick);
    };requestAnimationFrame(tick);
  })`)
  await check('圆角滑块更新位移图并回收旧filter，保持每个可见面板一个材质节点', radiusMaterial.settled && radiusMaterial.stableMs >= 250 && radiusMaterial.radius === '28px' && radiusMaterial.current !== radiusMaterial.previous && radiusMaterial.oldReleased && radiusMaterial.currentFilterExists && radiusMaterial.filters.every(f => f.owners.length === 1 && f.owners[0].connected && (f.owners[0].option === 'true' || ['card', 'dialog-content', 'select-content'].includes(f.owners[0].slot))) && radiusMaterial.filters.filter(f => f.owners[0]?.option !== 'true').length === radiusMaterial.surfaces)
  checks.at(-1).detail = radiusMaterial
  // 可见控件常驻材质；按精确owner核对，无孤儿或重复，不以总数放宽掩盖泄漏。
  await movePointer({x:1,y:1}); await wait(`!document.querySelector('[data-liquid-option-motion]')`)
  await check('移出控件后面板和可见果冻均有唯一材质，无孤儿或重复filter', `(()=>{const owners=[...document.querySelectorAll('[data-slot="card"],[data-slot="dialog-content"],[data-slot="select-content"],[data-liquid-option-glass]')].filter(${materialVisible}),filters=[...document.querySelectorAll('svg defs filter')];return filters.length===owners.length&&filters.every(f=>owners.filter(e=>e.style.getPropertyValue('--liquid-refraction').includes('#'+f.id+'"')).length===1)})()`)
  await check('低不透明度时图表底板透出背景且曲线文字保持完整，不叠加模糊', `(()=>{const e=document.querySelector('[data-testid="monitor-live-cpu-chart"] .recharts-wrapper'),s=getComputedStyle(e),c=document.createElement('canvas');c.width=c.height=1;const x=c.getContext('2d');x.fillStyle=s.backgroundColor;x.fillRect(0,0,1,1);const a=x.getImageData(0,0,1,1).data[3];return a>0&&a<128&&s.opacity==='1'&&s.filter==='none'&&s.backdropFilter==='none'&&!!e.querySelector('.recharts-line-curve')&&[...e.querySelectorAll('.recharts-cartesian-axis-tick-value')].some(n=>n.textContent.trim())})()`)
  await shot('appearance-light-extremes')
  await pressEscape(); await wait(`!${dlg}`)
  await check('Esc 取消回滚模式、三色、全部材质变量且无写请求', `JSON.stringify(${cssSnapshot})===${JSON.stringify(JSON.stringify(baseline))}&&window.appearanceFixture.puts===0`)
  await open()
  await check('重新打开表单恢复已保存数值，没有残留预览草稿', `${inputValue('背景主色')}==='#93c5fd'&&${inputValue('面板不透明度')}==='62'&&${inputValue('卡片圆角')}==='24'`)
  await clickText('更通透')
  await check('更通透预设整套更新并保持当前明暗模式', `${inputValue('面板不透明度')}==='40'&&${inputValue('模糊强度')}==='14'&&${inputValue('阴影强度')}==='35'&&document.documentElement.classList.contains('dark')`)
  await clickText('高对比')
  await check('高对比预设提高不透明度并可继续编辑为自定义', `${inputValue('面板不透明度')}==='95'&&${inputValue('模糊强度')}==='8'`)
  await fill('卡片圆角', 12)
  await check('修改预设后显示自定义', `${dlg}.querySelector('[data-testid="appearance-preset"]').textContent==='自定义'`)
  await clickText('减少特效')
  await check('减少特效实际关闭卡片和Portal模糊及装饰动效', `(()=>{const r=document.documentElement,c=document.querySelector('[data-slot="card"]'),d=${dlg};return r.dataset.reducedEffects==='true'&&r.style.getPropertyValue('--glass-blur')==='0px'&&getComputedStyle(c).backdropFilter==='none'&&getComputedStyle(d).backdropFilter==='none'&&getComputedStyle(document.body).backgroundImage==='none'&&getComputedStyle(d).transitionDuration.split(',').every(x=>parseFloat(x)===0)})()`)
  const reducedPoint = await ev(`(()=>{const r=${dlg}.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+12}})()`)
  await movePointer(reducedPoint)
  await sleep(120)
  await check('减少特效预设下真实hover无形变/折射但保留基本阅读底色', `(()=>{const e=${dlg},s=getComputedStyle(e);return e.dataset.liquidMotion!=='true'&&s.transform==='none'&&s.backdropFilter==='none'&&!e.style.getPropertyValue('--liquid-refraction')&&s.display!=='none'&&s.backgroundColor!=='rgba(0, 0, 0, 0)'})()`)
  await shot('appearance-reduced-effects')
  await clickText('恢复默认')
  await check('恢复默认完整替换草稿，允许取消而不直接写库', `${inputValue('面板不透明度')}==='45'&&${inputValue('模糊强度')}==='20'&&${inputValue('卡片圆角')}==='24'&&${inputValue('阴影强度')}==='45'&&document.documentElement.dataset.reducedEffects==='false'&&(${button('跟随系统')}).getAttribute('aria-pressed')==='true'&&window.appearanceFixture.puts===0`)
  await check('恢复默认同时预览移除背景图片，取消前没有删除已保存图片', `!getComputedStyle(document.body).backgroundImage.includes('url(')&&window.appearanceFixture.saved.background?.sha256===window.appearanceFixture.synthetic.pngMeta.sha256`)
  await close()
  await click('[data-testid="monitor-live-pause"]')
  await wait(`document.querySelector('[data-testid="monitor-live-pause"]').textContent.includes('继续更新')`)
  const paused = await ev(`({last:window.appearanceMonitorNode.getAttribute('data-live-last-index'),reads:window.appearanceFixture.monitorReads})`)
  await open(); await clickText('浅色'); await fill('背景主色', '#66aacc'); await fill('模糊强度', 0)
  await sleep(1000)
  await check('外观编辑不重挂监测节点，保留暂停画面并继续250ms后台轮询', `window.appearanceMonitorNode===document.querySelector('[data-testid="monitor-live-monitor"]')&&window.appearanceCpuNode===document.querySelector('[data-testid="monitor-live-cpu-chart"]')&&window.appearanceMonitorNode.getAttribute('data-live-last-index')===${JSON.stringify(paused.last)}&&document.querySelector('[data-testid="monitor-live-pause"]').textContent.includes('继续更新')&&window.appearanceFixture.monitorReads-${paused.reads}>=3`)
  await clickText('保存外观'); await wait(`!${dlg}&&window.appearanceFixture.puts===1`)
  await check('保存提交原始参数与CAS版本，成功后更新缓存但SQLite夹具为正本', `window.appearanceFixture.submitted[0].expectedRevision===7&&window.appearanceFixture.saved.revision===8&&window.appearanceFixture.saved.settings.mode==='light'&&window.appearanceFixture.saved.settings.backgroundA==='#66aacc'&&window.appearanceFixture.saved.settings.blur===0`)
  sessions.push(await ev(dumpFixture))
  await reloadFixture()
  await wait(`window.appearanceFixture?.reads>0&&document.querySelector('button[aria-label="外观设置"]')&&document.documentElement.style.getPropertyValue('--page-color-a')==='#66aacc'`)
  await open()
  await check('刷新页面后读取已保存外观，表单与实际CSS一致', `${inputValue('背景主色')}==='#66aacc'&&${inputValue('模糊强度')}==='0'&&(${button('浅色')}).getAttribute('aria-pressed')==='true'&&!document.documentElement.classList.contains('dark')`)
  await ev(`window.appearanceFixture.saveMode='500'`)
  await fill('背景主色', '#ffaa55'); await fill('阴影强度', 0); await clickText('保存外观')
  await wait(`${dlg}?.querySelector('[role="alert"]')?.textContent.includes('MOCK_APPEARANCE_SAVE_FAILED')`)
  await check('保存失败保留草稿和预览，已保存数据不变，可重试', `${inputValue('背景主色')}==='#ffaa55'&&document.documentElement.style.getPropertyValue('--page-color-a')==='#ffaa55'&&window.appearanceFixture.saved.settings.backgroundA==='#66aacc'&&!(${button('保存外观')}).disabled`)
  await ev(`window.appearanceFixture.saveMode='normal'`)
  await clickText('保存外观'); await wait(`!${dlg}`)
  await check('失败后重试成功只更新一次版本，不丢用户草稿', `window.appearanceFixture.saved.revision===9&&window.appearanceFixture.saved.settings.backgroundA==='#ffaa55'&&window.appearanceFixture.saved.settings.shadow===0`)
  await open(); await fill('背景主色', '#dd6633')
  await ev(`window.appearanceFixture.external({backgroundA:'#334455',mode:'dark'})`)
  await clickText('保存外观')
  await wait(`${dlg}?.querySelector('[role="alert"]')?.textContent.includes('MOCK_APPEARANCE_CONFLICT')`)
  await check('CAS冲突不覆盖另一窗口外观并保留当前草稿与预览', `window.appearanceFixture.saved.settings.backgroundA==='#334455'&&window.appearanceFixture.saved.revision===10&&${inputValue('背景主色')}==='#dd6633'&&document.documentElement.style.getPropertyValue('--page-color-a')==='#dd6633'`)
  await clickText('重新加载已保存外观')
  await wait(`${inputValue('背景主色')}==='#334455'`)
  await check('冲突后重新读取同步版本、表单和预览，取消回到新的已保存值', `document.documentElement.style.getPropertyValue('--page-color-a')==='#334455'&&(${button('深色')}).getAttribute('aria-pressed')==='true'`)
  await close()
  await check('关闭冲突重载面板后仍显示服务端新值', `document.documentElement.style.getPropertyValue('--page-color-a')==='#334455'&&document.documentElement.classList.contains('dark')`)
  const beforeSystemSave = await ev('window.appearanceFixture.puts')
  await open(); await clickText('跟随系统'); await clickText('保存外观'); await wait(`!${dlg}`)
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })
  await wait(`!document.documentElement.classList.contains('dark')`)
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] })
  await wait(`document.documentElement.classList.contains('dark')`)
  await check('系统明暗变化即时跟随且保存的语义仍为system，没有额外写库', `window.appearanceFixture.saved.settings.mode==='system'&&window.appearanceFixture.puts===${beforeSystemSave + 1}`)
  await open(); await clickText('浅色')
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] })
  await frames()
  await check('预览固定浅色时不受系统深色覆盖', `!document.documentElement.classList.contains('dark')`)
  await pressEscape(); await wait(`!${dlg}`)
  await check('取消模式预览恢复system并按当下系统解析', `document.documentElement.classList.contains('dark')&&window.appearanceFixture.saved.settings.mode==='system'`)
  await open(); await fill('卡片圆角', 28); await ev('window.appearanceFixture.holdPut=true')
  const beforePut = await ev('window.appearanceFixture.puts')
  await clickText('保存外观'); await wait('window.appearanceFixture.putGates.length===1')
  await pressEscape()
  await ev(`document.querySelector('header button[title^="切换到"]')?.click()`)
  await check('保存飞行中锁定表单、Esc关闭与主题快捷切换，不重复提交', `${dlg}&&${dlg}.querySelector('fieldset').disabled&&(${button('正在保存…')}).disabled&&window.appearanceFixture.puts===${beforePut + 1}`)
  await ev('window.appearanceFixture.releasePuts()'); await wait(`!${dlg}`)
  // 快捷主题保存同样属于全局在途写，不能从另一入口同时开启外观草稿。
  await ev('window.appearanceFixture.holdPut=true')
  await click('header button[title^="切换到"]'); await wait('window.appearanceFixture.putGates.length===1')
  await check('快捷主题PUT延迟期间外观入口disabled，避免并行预览覆盖结果', `document.querySelector('button[aria-label="外观设置"]').disabled===true`)
  await ev('window.appearanceFixture.releasePuts()')
  await wait(`!document.querySelector('button[aria-label="外观设置"]').disabled`)
  // 后面的初GET关闭场景按深色缓存起步，快捷键应切至浅色。
  if (!await ev(`document.documentElement.classList.contains('dark')`)) {
    await click('header button[title^="切换到"]')
    await wait(`document.documentElement.classList.contains('dark')`)
  }
  // Select 本身没有改实现，验证它的 Portal 继承根变量且不被新玻璃层裁切。
  await click('[data-slot="sidebar-inner"] [data-slot="select-trigger"]')
  await wait(`document.querySelector('[data-slot="select-content"][data-state="open"]')`)
  await sleep(200)
  await check('设备Select Portal继承材质变量并处于视口内', `(()=>{const e=document.querySelector('[data-slot="select-content"][data-state="open"]'),r=e.getBoundingClientRect(),s=getComputedStyle(e);return !document.getElementById('root').contains(e)&&s.getPropertyValue('--glass-radius').trim()==='28px'&&r.left>=-1&&r.right<=innerWidth+1&&r.top>=-1&&r.bottom<=innerHeight+1})()`)
  await pressEscape()
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
  await sleep(300); await open()
  await clickText('高对比'); await fill('卡片圆角', 12); await fill('模糊强度', 24)
  await check('390px窄屏弹窗不溢出，固定页脚取消与保存均在屏内', `(()=>{const e=${dlg},r=e.getBoundingClientRect(),buttons=[${button('取消')},${button('保存外观')}];return r.left>=8&&r.right<=innerWidth-8&&r.top>=0&&r.bottom<=innerHeight&&buttons.every(b=>{const a=b.getBoundingClientRect();return a.left>=r.left&&a.right<=r.right+1&&a.top>=0&&a.bottom<=innerHeight})&&e.scrollWidth<=e.clientWidth+1})()`)
  await ev(`${dlg}.querySelector('fieldset').parentElement.scrollTop=9999`)
  await frames()
  await check('长表单只滚动内容，页脚仍可操作且根页面无横向溢出', `(()=>{const e=${dlg},b=${button('保存外观')},r=b.getBoundingClientRect();return e.querySelector('fieldset').parentElement.scrollTop>0&&r.bottom<=innerHeight&&r.top>=0&&document.documentElement.scrollWidth<=innerWidth+1})()`)
  await shot('appearance-390px')
  await close()
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1080, deviceScaleFactor: 1, mobile: false })
  await sleep(300)
  sessions.push(await ev(dumpFixture))
  // 延迟首次读取：关掉尚未初始化的面板后，旧响应不能重新开启预览会话。
  await ev(`sessionStorage.setItem('__appearance_hold_get','true')`)
  await reloadFixture()
  await wait(`window.appearanceFixture?.getGates.length>0&&document.querySelector('button[aria-label="外观设置"]')`)
  await click('button[aria-label="外观设置"]'); await wait(`${dlg}`)
  await check('首次GET等待时禁用编辑但允许取消关闭', `${dlg}.querySelector('fieldset').disabled&&!(${button('取消')}).disabled`)
  await pressEscape(); await wait(`!${dlg}`)
  await ev('window.appearanceFixture.releaseGets()')
  await sleep(200)
  const afterHeldRead = await ev('window.appearanceFixture.puts')
  await click('header button[title^="切换到"]')
  await wait(`window.appearanceFixture.puts===${afterHeldRead + 1}`)
  await check('延迟初GET完成后未偷偷重开预览，快捷切换仍可保存', `!${dlg}&&window.appearanceFixture.saved.settings.mode==='light'&&!document.documentElement.classList.contains('dark')`)
  await open(); await fill('背景辅色', '#556677')
  // 重新读取也必须以当前面板会话为界，关闭后不能迟到地preview。
  await ev(`window.appearanceFixture.saveMode='500'`); await clickText('保存外观')
  await wait(`${dlg}?.querySelector('[role="alert"]')?.textContent.includes('MOCK_APPEARANCE_SAVE_FAILED')`)
  await ev('window.appearanceFixture.holdGet=true')
  await clickText('重新加载已保存外观'); await wait('window.appearanceFixture.getGates.length>0')
  await pressEscape(); await wait(`!${dlg}`)
  await ev(`window.appearanceFixture.saveMode='normal';window.appearanceFixture.releaseGets()`)
  await sleep(200)
  await check('关闭面板后迟到的重新读取不会恢复草稿预览或重开面板', `!${dlg}&&document.documentElement.style.getPropertyValue('--page-color-b')===window.appearanceFixture.saved.settings.backgroundB`)
  await open(); await clickText('深色'); await clickText('减少特效')
  await shot('appearance-dark-reduced')
  await close()
  // 使用实际请求工作台编辑器，防止主题给透明输入层涂底色后把高亮层整个遮住。
  await ev(`[...document.querySelectorAll('[data-sidebar="menu-button"]')].find(e=>e.querySelector('span')?.textContent==='接口测试').click()`)
  await wait(`location.hash==='#/apitest'&&document.querySelector('[data-testid="quick-open"]')`)
  await ev(`document.querySelector('[data-testid="quick-open"]').querySelector('button,[role="button"]').click()`)
  await wait(`document.querySelector('#quick-body')&&document.querySelector('input[aria-label="请求地址"]')`)
  await ev(`(()=>{const e=document.querySelector('select[aria-label="本次执行环境"]');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(e,'1');e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)
  await wait(`!document.querySelector('[data-testid="quick-send"]').disabled`)
  await sleep(180)
  // 用可编辑的真实工作台地址输入框；运行中的monitor输入框为disabled，浏览器可抑制其指针事件。
  await ev(`window.appearanceProtectedDialog=document.querySelector('input[aria-label="请求地址"]').closest('[data-slot="dialog-content"]');true`)
  const titlePoint = await ev(`(()=>{const r=window.appearanceProtectedDialog.querySelector('[data-slot="dialog-title"]').getBoundingClientRect();return{x:r.x+22,y:r.y+r.height/2}})()`)
  await ev(`window.appearanceProtectedEvents=[];for(const name of ['pointermove','pointerdown','pointerup','pointercancel','dragstart','dragend'])document.addEventListener(name,e=>window.appearanceProtectedEvents.push({type:e.type,tag:e.target?.tagName,label:e.target?.getAttribute?.('aria-label'),x:e.clientX,y:e.clientY,trusted:e.isTrusted}),true);true`)
  await movePointer(titlePoint)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...titlePoint })
  await movePointer({ x: titlePoint.x + 24, y: titlePoint.y + 10 }, true)
  await wait(`window.appearanceProtectedDialog.dataset.liquidHover==='true'`)
  const protectedInputPoint = await ev(`(()=>{const r=document.querySelector('input[aria-label="请求地址"]').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`)
  await movePointer(protectedInputPoint, true)
  const dragProtection = await ev(`(()=>{const e=window.appearanceProtectedDialog,p=${JSON.stringify(protectedInputPoint)},hit=document.elementFromPoint(p.x,p.y),input=document.querySelector('input[aria-label="请求地址"]'),r=input.getBoundingClientRect();return{titlePoint:${JSON.stringify(titlePoint)},pointer:p,hit:{tag:hit?.tagName,label:hit?.getAttribute('aria-label'),className:hit?.className},inputRect:{left:r.left,right:r.right,top:r.top,bottom:r.bottom},inputDisabled:input.disabled,marker:e.dataset.liquidMotion,x:e.style.getPropertyValue('--liquid-x'),y:e.style.getPropertyValue('--liquid-y'),transform:getComputedStyle(e).transform,events:window.appearanceProtectedEvents.slice(-12)}})()`)
  console.log('标题拖动进入输入框证据：' + JSON.stringify(dragProtection))
  await check('从标题起拖进入编辑框不缩放字形或破坏输入焦点', `window.appearanceProtectedDialog.dataset.liquidMotion==='true'&&Math.abs(parseFloat(window.appearanceProtectedDialog.style.getPropertyValue('--jelly-y'))||0)<=2&&getComputedStyle(window.appearanceProtectedDialog).transform==='none'&&getComputedStyle(window.appearanceProtectedDialog).scale==='none'`)
  checks.at(-1).detail = dragProtection
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...protectedInputPoint })
  await movePointer({ x: 1, y: 1 })
  await wait(`!window.appearanceProtectedDialog.dataset.liquidMotion`)
  await ev(`window.appearanceNativeEvents=[];window.appearanceNativeKeys=[];document.querySelector('select[aria-label="请求方法"]').addEventListener('change',e=>window.appearanceNativeEvents.push({value:e.target.value,trusted:e.isTrusted,native:e.target instanceof HTMLSelectElement}));document.addEventListener('keydown',e=>window.appearanceNativeKeys.push({key:e.key,trusted:e.isTrusted}));true`)
  await click('button[aria-label="请求方法"]')
  await wait(`document.querySelector('[data-native-select-menu]')&&document.activeElement?.getAttribute('role')==='option'`)
  await wait(`document.querySelector('[data-native-select-menu]').dataset.liquidScene==='true'&&document.querySelector('[data-native-select-menu]').style.getPropertyValue('--liquid-refraction').includes('#')`)
  await wait(`document.querySelector('[data-native-select-menu]').getAnimations().every(a=>!a.pending&&a.playState!=='running')`)
  await frames()
  const nativePickerStyle=await ev(`(()=>{const e=document.querySelector('[data-native-select-menu]'),s=getComputedStyle(e),a=getComputedStyle(e,'::after'),o=e.querySelector('[role="option"]');return{scene:e.dataset.liquidScene,radius:s.borderRadius,blur:s.backdropFilter,foregroundFilter:s.filter,materialFilter:a.filter,materialBackdrop:a.backdropFilter,ownRefraction:e.style.getPropertyValue('--liquid-refraction'),sceneImage:s.getPropertyValue('--scene-image').trim(),materialImage:a.backgroundImage,optionRadius:getComputedStyle(o).borderRadius,bridgeHidden:getComputedStyle(document.querySelector('select[aria-label="请求方法"]')).display==='none'}})()`)
  const nativePickerId=nativePickerStyle.ownRefraction.match(/#([^"\)]+)/)?.[1]
  await check('所有原生单选接入共用圆角玻璃弹层与清晰选项',nativePickerStyle.bridgeHidden&&parseFloat(nativePickerStyle.radius)>=16&&nativePickerStyle.scene==='true'&&nativePickerStyle.blur==='none'&&nativePickerStyle.foregroundFilter==='none'&&nativePickerStyle.materialBackdrop==='none'&&!!nativePickerId&&nativePickerStyle.materialFilter.includes(nativePickerId)&&nativePickerStyle.materialFilter.includes('blur(')&&parseFloat(nativePickerStyle.optionRadius)>=12)
  checks.at(-1).detail=nativePickerStyle
  await shot('appearance-unified-picker')
  await nativeKey('ArrowDown');await wait(`document.activeElement?.textContent.trim()==='POST'`);await nativeKey('Enter')
  await wait(`!document.querySelector('[data-native-select-menu]')`)
  await check('玻璃菜单真实键盘操作经select桥接单次回写原值',`document.querySelector('select[aria-label="请求方法"]').value==='POST'&&window.appearanceNativeEvents.length===1&&window.appearanceNativeEvents[0].native&&window.appearanceNativeEvents[0].value==='POST'&&window.appearanceNativeKeys.some(e=>e.key==='Enter'&&e.trusted)`)
  await click('input[aria-label="请求地址"]')
  await send('Input.insertText', { text: '{{base}}/appearance-fixture' })
  await click('#quick-body')
  await send('Input.insertText', { text: '{"note":"appearance-fixture","times":"{{times}}"}' })
  await frames()
  const highlightLayers = `(()=>{const input=document.querySelector('input[aria-label="请求地址"]'),ta=document.querySelector('#quick-body'),layer=input?.previousElementSibling,pre=ta?.parentElement.querySelector('pre');const transparent=e=>getComputedStyle(e).backgroundColor==='rgba(0, 0, 0, 0)';return !!input&&!!ta&&!!layer&&!!pre&&input.classList.contains('text-transparent')&&ta.classList.contains('text-transparent')&&transparent(input)&&transparent(ta)&&layer.textContent===input.value&&pre.textContent.includes('appearance-fixture')&&getComputedStyle(pre).visibility==='visible'&&[...pre.querySelectorAll('span')].some(e=>e.textContent.includes('appearance-fixture')&&getComputedStyle(e).color!=='rgba(0, 0, 0, 0)')})()`
  await check('实际工作台输入后VarInput与CodeArea背景透明，高亮内容可见', highlightLayers)
  await shot('appearance-workbench-highlight-light')
  await checkUrlPixels('light')
  await ev(`document.querySelector('header button[title^="切换到"]').click()`)
  await wait(`document.documentElement.classList.contains('dark')`)
  // color/background-color有200ms过渡；必须在其稳定后评估真实可读性和截图。
  await sleep(300)
  await frames()
  await check('切换深色后输入层仍透明，高亮层与真实输入保持一致', highlightLayers)
  const darkReadability = await ev(`(()=>{
    const d=document.querySelector('#quick-body').closest('[data-slot="dialog-content"]'),h=d.querySelector('[data-slot="dialog-title"]'),b=d.querySelector('[data-testid="quick-send"]'),input=d.querySelector('input[aria-label="请求名称"]'),url=d.querySelector('input[aria-label="请求地址"]'),urlText=url.previousElementSibling.querySelector('span:last-child');
    const normal=[...d.querySelectorAll('span')].find(e=>e.textContent.includes('草稿自动保存到本机加密库'));
    const ctx=new OffscreenCanvas(1,1).getContext('2d');
    const rgba=color=>{ctx.clearRect(0,0,1,1);ctx.fillStyle=color;ctx.fillRect(0,0,1,1);const p=ctx.getImageData(0,0,1,1).data;return[p[0]/255,p[1]/255,p[2]/255,p[3]/255]};
    const blend=(a,b)=>a.slice(0,3).map((x,i)=>x*a[3]+b[i]*(1-a[3])).concat(1);
    const luminance=a=>a.slice(0,3).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4).reduce((sum,x,i)=>sum+x*[.2126,.7152,.0722][i],0);
    const ratio=(a,b)=>{const x=luminance(a),y=luminance(b);return(Math.max(x,y)+.05)/(Math.min(x,y)+.05)};
    const ds=getComputedStyle(d),hs=getComputedStyle(h),bs=getComputedStyle(b),ns=getComputedStyle(normal),is=getComputedStyle(input),us=getComputedStyle(urlText),host=getComputedStyle(url.parentElement),card=getComputedStyle(document.documentElement).getPropertyValue('--card').trim();
    const film=d.dataset.liquidScene==='true'?ds.getPropertyValue('--glass-material').trim():ds.backgroundColor,sceneBase=d.dataset.liquidScene==='true'?ds.getPropertyValue('--scene-color').trim():card;
    const base=rgba(card),back=blend(rgba(film),rgba(sceneBase)),buttonBack=blend(rgba(bs.backgroundColor),back),urlBack=blend(rgba(host.backgroundColor),back);
    return{dark:document.documentElement.classList.contains('dark'),dialog:{background:ds.backgroundColor,film,sceneBase,color:ds.color,opacity:ds.opacity},h2:{color:hs.color},normal:{text:normal.textContent,color:ns.color},primary:{background:bs.backgroundColor,color:bs.color,opacity:bs.opacity,disabled:b.disabled},input:{background:is.backgroundColor,color:is.color},url:{text:urlText.textContent,color:us.color,background:host.backgroundColor,layerInlineColor:url.previousElementSibling.style.color},composition:'computed material film over fixed scene base (wallpaper excluded; wallpaper pixels checked separately)',card,composedBackground:back,cardLuminance:luminance(base),backgroundLuminance:luminance(back),dialogRatio:ratio(blend(rgba(ds.color),back),back),h2Ratio:ratio(blend(rgba(hs.color),back),back),normalRatio:ratio(blend(rgba(ns.color),back),back),primaryRatio:ratio(blend(rgba(bs.color),buttonBack),buttonBack),urlRatio:ratio(blend(rgba(us.color),urlBack),urlBack)}
  })()`)
  console.log('稳定深色正文与按钮配色：' + JSON.stringify(darkReadability))
  await check('深色正文及标题随主题同步，按阅读底色基准对比至少4.5', darkReadability.dark && darkReadability.cardLuminance < .1 && darkReadability.backgroundLuminance < .15 && darkReadability.dialogRatio >= 4.5 && darkReadability.h2Ratio >= 4.5 && darkReadability.normalRatio >= 4.5)
  checks.at(-1).detail = darkReadability
  await check('深色主按钮为可用状态且文字与按钮底色对比至少4.5', !darkReadability.primary.disabled && Number(darkReadability.primary.opacity) === 1 && darkReadability.primaryRatio >= 4.5)
  checks.at(-1).detail = darkReadability.primary
  await check('切深色后VarInput普通地址片段同步文字色，基准对比至少4.5', darkReadability.url.text.includes('/appearance-fixture') && darkReadability.urlRatio >= 4.5)
  checks.at(-1).detail = { ...darkReadability.url, contrast: darkReadability.urlRatio }
  await shot('appearance-workbench-highlight-dark')
  await checkUrlPixels('dark')
  await sleep(600)
  await pressEscape(); await wait(`!document.querySelector('#quick-body')`)
  await checkBackgroundUpload()
  }
  await check('全部写请求只到本机外观或草稿夹具，零发送/监测控制/其它业务写', `window.appearanceFixture.requests.filter(x=>x.m!=='GET').every(x=>x.m==='PUT'&&(x.p==='/api/appearance'||(x.p.startsWith('/api/apitest/workspaces/')&&/^[0-9a-f-]{36}$/.test(x.p.split('/').at(-1)))))`)
  await check('全部文档夹具API都有处理且无未处理拒绝', [...sessions, await ev(dumpFixture)].every(x=>x && x.unexpected.length === 0))
  await check('CDP拦截层没有捕获任何漏出的真实API或外网请求', blocked.length === 0)
  await check('页面没有未捕获异常', exceptions.length === 0)
} catch (error) {
  checks.push({ name: '专项完整执行', passed: false, error: error.message })
  console.error(error.stack || error)
  try { await shot('appearance-failure') } catch {}
} finally {
  try { fixtureState = await ev(dumpFixture) } catch {}
  try { await ev('window.appearanceFixture?.releaseGets();window.appearanceFixture?.releasePuts();window.appearanceFixture?.releaseImages()') } catch {}
  try { if (scriptId) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }) } catch {}
  try { await send('Fetch.disable') } catch {}
  ws.close()
  await fetch(CDP + '/json/close/' + target.id).catch(() => {})
}
// API图片故障是上传恢复用例刻意注入的夹具；此门禁只管真实静态服务的文档/产物资源。
const resourceChecks = { documentLoaded: loadedResources.some(r => r.type === 'Document'), scriptLoaded: loadedResources.some(r => r.type === 'Script'), stylesheetLoaded: loadedResources.some(r => r.type === 'Stylesheet'), allHttp2xx: loadedResources.every(r => r.status >= 200 && r.status < 300), noLoadFailures: failedResources.length === 0 }
const resourceEvidence = { passed: Object.values(resourceChecks).every(Boolean), cacheDisabled: true, checks: resourceChecks, loadedResources, failedResources }
checks.push({ name: '实际文档、脚本和样式均已加载，静态资源全部HTTP 2xx且无加载失败', passed: resourceEvidence.passed })
await writeFile(join(OUTPUT, 'loaded-resources.json'), JSON.stringify(resourceEvidence, null, 2))
const failed = checks.filter(item => !item.passed).length
const summary = { total: checks.length, passed: checks.length - failed, failed, checks, exceptions, blocked, fixtureState, sessions, resources: resourceEvidence, trueDeviceChecks: 0, apiMode: 'independent-appearance-browser-fixture', scope: process.env.SP_APPEARANCE_MOTION_TIMING_ONLY === '1' ? 'incremental-material-and-highlight-timing' : process.env.SP_APPEARANCE_POINTER_ONLY === '1' ? 'incremental-control-pointer-continuity' : 'full-appearance-regression', app: APP, cdp: CDP }
await writeFile(join(OUTPUT, 'appearance-ui-summary.json'), JSON.stringify(summary, null, 2))
console.log(`外观 UI：${summary.passed}/${summary.total}，失败 ${failed}`)
process.exitCode = failed ? 1 : 0
