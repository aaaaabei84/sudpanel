import { requiredUiUrl } from './isolated-ui.mjs'
// GPU正文闪烁回归。仅连接调用方已启动的独立Chrome/静态服务；不启动Java/ADB/正式应用。
// SP_APP_URL=http://127.0.0.1:18930/ SP_CDP=http://127.0.0.1:9360 \
// SP_OUTPUT_DIR=/tmp/sudpanel-flicker-red node tools/apitest-verify/flicker-ui-check.mjs
// 默认每页80帧(>=40)，复用相邻flicker-fixture.js。可设置SP_FLICKER_FRAMES、SP_FLICKER_PAGES。
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pixels } from './png-pixels.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const APP = (requiredUiUrl('SP_APP_URL')).replace(/\/?$/, '/')
const CDP = (requiredUiUrl('SP_CDP')).replace(/\/$/, '')
const OUTPUT = process.env.SP_OUTPUT_DIR || join(HERE, 'ui-check')
const FRAME_COUNT = Number(process.env.SP_FLICKER_FRAMES || 80)
const PAGES = (process.env.SP_FLICKER_PAGES || 'cases,quick,monitor').split(',')
const SAVE_ALL = process.env.SP_FLICKER_SAVE_ALL === '1'
const WALLPAPER = process.env.SP_FLICKER_WALLPAPER === '1'
if (!Number.isInteger(FRAME_COUNT) || FRAME_COUNT < 40 || FRAME_COUNT > 480) throw Error('SP_FLICKER_FRAMES必须为40至480')
if (PAGES.some(p => !['cases', 'quick', 'monitor'].includes(p))) throw Error('SP_FLICKER_PAGES仅允许cases,quick,monitor')
for (const raw of [APP, CDP]) {
  const u = new URL(raw)
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || !u.port || ['18790', '9222', '9223'].includes(u.port)) throw Error('只允许独立127.0.0.1 HTTP/CDP端口')
}
if (new URL(APP).port === new URL(CDP).port) throw Error('APP和CDP端口不可相同')
await mkdir(OUTPUT, { recursive: true })
const fixture = await readFile(process.env.SP_FLICKER_FIXTURE || join(HERE, 'flicker-fixture.js'), 'utf8')
const target = await (await fetch(CDP + '/json/new?about:blank', { method: 'PUT' })).json()
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
let nextId = 0
const pending = new Map(), errors = [], blocked = [], results = [], layers = []
const staticRequests = new Map(), loadedResources = [], failedResources = []
const isStaticHttp = raw => { const u = new URL(raw); return /^https?:$/.test(u.protocol) && !u.pathname.startsWith('/api/') }
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++nextId
  const timer = setTimeout(() => { pending.delete(id); reject(Error('CDP deadline ' + method)) }, 20000)
  pending.set(id, message => { clearTimeout(timer); message.error ? reject(Error(JSON.stringify(message.error))) : resolve(message.result) })
  ws.send(JSON.stringify({ id, method, params }))
})
ws.addEventListener('message', event => {
  const m = JSON.parse(event.data)
  if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text)
  if (m.method === 'LayerTree.layerTreeDidChange') layers.push({ t: Date.now(), count: m.params.layers?.length || 0 })
  if (m.method === 'Network.requestWillBeSent' && isStaticHttp(m.params.request.url)) {
    staticRequests.set(m.params.requestId, { url: m.params.request.url, type: m.params.type, loaderId: m.params.loaderId })
  }
  if (m.method === 'Network.responseReceived' && isStaticHttp(m.params.response.url)) {
    const { requestId, response, type, loaderId } = m.params
    loadedResources.push({ requestId, url: response.url, type, loaderId, status: response.status, mimeType: response.mimeType, fromDiskCache: !!response.fromDiskCache, fromServiceWorker: !!response.fromServiceWorker })
  }
  if (m.method === 'Network.loadingFailed' && staticRequests.has(m.params.requestId)) {
    failedResources.push({ ...staticRequests.get(m.params.requestId), error: m.params.errorText, canceled: !!m.params.canceled })
  }
  if (m.method === 'Fetch.requestPaused') {
    const { requestId, request } = m.params, u = new URL(request.url)
    if (WALLPAPER && u.origin === new URL(APP).origin && u.pathname === '/api/appearance/background' && request.method === 'GET') {
      void (async () => {
        const r = await ev(`appearanceFixture.imageResponse(${JSON.stringify(u.searchParams.get('sha256'))})`)
        await send('Fetch.fulfillRequest', { requestId, responseCode:r.status, responseHeaders:[{name:'Content-Type',value:r.contentType}], body:r.base64 })
      })().catch(e => errors.push(e.message)); return
    }
    const allow = u.origin === new URL(APP).origin && !u.pathname.startsWith('/api/')
    if (!allow) blocked.push({ url: u.origin + u.pathname, method: request.method })
    void send(allow ? 'Fetch.continueRequest' : 'Fetch.failRequest', allow ? { requestId } : { requestId, errorReason: 'BlockedByClient' }).catch(e => errors.push(e.message))
  }
})
const ev = async expression => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails))
  return r.result.value
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const wait = async expression => {
  const deadline = Date.now() + 16000
  while (Date.now() < deadline) {
    try { if (await ev(`Boolean(${expression})`)) return } catch (e) { if (!/context|navigat/i.test(e.message)) throw e }
    await sleep(70)
  }
  throw Error('UI deadline: ' + expression)
}
const rect = r => ({ x: r.x, y: r.y, width: r.width, height: r.height })
const median = values => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null }
const gaps = values => values.slice(1).map((v, i) => v - values[i])

async function hardwareGpuInfo() {
  // SystemInfo只能发给browser target；读取当前隔离Chrome，不创建另一浏览器。
  const version = await (await fetch(CDP + '/json/version')).json()
  const socket = new WebSocket(version.webSocketDebuggerUrl)
  let info
  try {
    info = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('SystemInfo.getInfo deadline')), 20000)
      socket.addEventListener('open', () => socket.send(JSON.stringify({ id: 1, method: 'SystemInfo.getInfo' })))
      socket.addEventListener('error', () => { clearTimeout(timer); reject(Error('GPU browser CDP connection failed')) })
      socket.addEventListener('message', event => {
        const message = JSON.parse(event.data)
        if (message.id !== 1) return
        clearTimeout(timer)
        message.error ? reject(Error(JSON.stringify(message.error))) : resolve(message.result)
      })
    })
  } finally { socket.close() }
  const renderer = String(info.gpu?.auxAttributes?.glRenderer || '')
  const commandLine = String(info.commandLine || '')
  const disabled = /(?:^|\s)--disable-gpu(?:=|\s|$)|(?:^|\s)--disable-gpu-compositing(?:=|\s|$)/.test(commandLine)
  const software = /swiftshader|llvmpipe|softpipe|software|microsoft basic render/i.test(renderer)
  const headed = !/(?:^|\s)--headless(?:=|\s|$)/.test(commandLine)
  const compositing = String(info.gpu?.featureStatus?.gpu_compositing || '')
  const passed = !!renderer && !!commandLine && !disabled && !software && headed && /^enabled(?:_|$)/.test(compositing)
  return { passed, renderer, disabled, software, headed, compositing, commandLine, featureStatus: info.gpu?.featureStatus, devices: info.gpu?.devices, auxAttributes: info.gpu?.auxAttributes }
}

// 与appearance-ui-check一致的RGB/RGBA非交错PNG解码；像素来自真实GPU截图。
function whitePixels(image, box) {
  // CSS bbox只用于找到区域；通过真实像素判正文，不以DOM存在/可见作为通过依据。
  const sx = image.width / 1440, sy = image.height / 1000
  const left = Math.max(0, Math.floor(box.x * sx)), top = Math.max(0, Math.floor(box.y * sy))
  const right = Math.min(image.width, Math.ceil((box.x + box.width) * sx)), bottom = Math.min(image.height, Math.ceil((box.y + box.height) * sy))
  let count = 0
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
    const n = (y * image.width + x) * image.channels, r = image.data[n], g = image.data[n + 1], b = image.data[n + 2]
    if (Math.min(r, g, b) > 150 && Math.max(r, g, b) - Math.min(r, g, b) < 65) count++
  }
  return count
}

function materialLuma(image, box) {
  const sx=image.width/1440,sy=image.height/1000
  let sum=0,count=0
  for(let y=Math.ceil(box.y*sy);y<Math.floor((box.y+box.height)*sy);y++)for(let x=Math.ceil(box.x*sx);x<Math.floor((box.x+box.width)*sx);x++){
    const p=(y*image.width+x)*image.channels
    sum+=image.data[p]*.2126+image.data[p+1]*.7152+image.data[p+2]*.0722;count++
  }
  if(!count)throw Error('Empty material patch')
  return sum/count/255
}

// 每次导航都安装既有全mock夹具，并额外记录真正发生的采样读取时间。
const instrumentation = `;(()=>{
 const request=window.fetch;
 window.flickerClock={polls:[],presented:[],input:[]};
 for(const type of ['pointerdown','pointerup','click','keydown'])document.addEventListener(type,e=>window.flickerClock.input.push({type:e.type,t:performance.now(),trusted:e.isTrusted,key:e.key||null,button:e.button??null,target:e.target instanceof Element?e.target.outerHTML.slice(0,300):null}),true);
 window.fetch=async(input,init)=>{const url=new URL(typeof input==='string'?input:input.url,location.href);if(url.pathname==='/api/monitor')window.flickerClock.polls.push(performance.now());return request(input,init)};
 new MutationObserver(rs=>{for(const r of rs)if(r.attributeName==='data-live-last-index')window.flickerClock.presented.push({t:performance.now(),index:r.target.getAttribute(r.attributeName)})}).observe(document,{subtree:true,attributes:true,attributeFilter:['data-live-last-index']});
})()`
const panelExpression = page => page === 'cases'
  ? `document.querySelector('[data-testid="case-group-env-bar"]')?.closest('[role="dialog"]')`
  : page === 'quick' ? `document.querySelector('input[aria-label="请求地址"]')?.closest('[role="dialog"]')`
    : `document.querySelector('[data-testid="monitor-live-monitor"]')`

async function setup(page) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
  const destination = new URL(APP); destination.searchParams.set('flicker-fixture', page); destination.hash = page === 'monitor' ? '/monitor' : '/apitest'
  await send('Page.navigate', { url: destination.href })
  await wait('window.appearanceFixture?.reads>0&&document.documentElement.classList.contains("dark")')
  if (WALLPAPER) {
    const token = await ev('appearanceFixture.loadToken')
    await ev('appearanceFixture.seedVisualImage()'); await send('Page.reload')
    await wait(`window.appearanceFixture?.loadToken!==${JSON.stringify(token)}&&window.appearanceFixture?.reads>0&&document.documentElement?.dataset.customBackground==='true'`)
  }
  if (page === 'cases') {
    await wait(`document.querySelector('[aria-label="用例管理"]')`)
    await ev(`(()=>{window.caseOpeningFrames=[];const start=performance.now();const record=()=>{const e=document.querySelector('[data-testid=case-manager-dialog]');if(e&&getComputedStyle(e).opacity==='1')window.caseOpeningFrames.push(document.querySelectorAll('[data-testid^=case-pick-]').length);if(performance.now()-start<1500)requestAnimationFrame(record)};requestAnimationFrame(record);document.querySelector('[aria-label="用例管理"]').click()})()`)
    await wait(`document.querySelectorAll('[data-testid^="case-pick-"]').length===180`)
  } else if (page === 'quick') {
    await wait(`document.querySelector('[data-testid="quick-open"]')`)
    await ev(`document.querySelector('[data-testid="quick-open"]').querySelector('button,[role="button"]').click()`)
    await wait(`document.querySelector('#quick-body')&&document.querySelector('input[aria-label="请求地址"]')`)
    // 填入纯夹具长正文，使滚动落在真实编辑区，避免把标题正常滚出弹窗误判为丢帧。
    await ev(`(()=>{const e=document.querySelector('#quick-body'),value=JSON.stringify(Object.fromEntries(Array.from({length:90},(_,i)=>['fixture_'+i,'LOCAL_MOCK_ONLY'])),null,2);Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,value);e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)
  } else {
    await wait(`document.querySelector('[data-testid="monitor-live-monitor"]')?.getAttribute('data-live-stream')==='appearance-running-monitor'&&document.querySelector('[data-testid="monitor-live-cpu-chart"] .recharts-line-curve')`)
    // 真正测试图表卡：把CPU/PSS/内存分项与静态标题滚入视口，而非只测试上方采样控制。
    await ev(`document.querySelector('[data-testid="monitor-live-monitor"]').scrollIntoView({block:'start'})`)
  }
  await wait(panelExpression(page))
  if (!WALLPAPER) await ev(`document.body.style.backgroundImage='repeating-linear-gradient(28deg,#072f55 0px,#0c7790 75px,#f6c273 145px,#273a68 210px)'`)
  await sleep(900)
  // 等首轮可见区材质和进场动画稳定，之后分别验证大面板身份与选项资源上限。
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
  await wait(`!document.querySelector('[data-liquid-option-motion]')`)
  await ev(`(()=>{
    const root=${panelExpression(page)}, title=root.querySelector('[data-slot="dialog-title"],[data-slot="card-title"]');
    if(!title)throw Error('Missing static title');
    const f=window.flickerTrace={root,title,start:performance.now(),pollStart:window.flickerClock.polls.length,presentStart:window.flickerClock.presented.length,inputStart:window.flickerClock.input.length,filterAdded:[],filterRemoved:[],hrefChanges:0,rootRemoved:0};
    f.chartRoots=${JSON.stringify(page)}==='monitor'?['monitor-live-cpu-chart','monitor-live-memory-chart','monitor-live-breakdown'].map(id=>document.querySelector('[data-testid="'+id+'"]')):[];
    f.filterIds=[...document.querySelectorAll('svg defs filter')].map(e=>e.id);f.surfaceFilters=[...document.querySelectorAll('[data-slot=card],[data-slot=dialog-content],[data-slot=select-content],[data-slot=sheet-content],.glass-panel,.glass-card,[role=listbox]')].filter(e=>!e.dataset.liquidOptionGlass&&e.style.getPropertyValue('--liquid-refraction')).map(e=>e.style.getPropertyValue('--liquid-refraction'));
    f.observer=new MutationObserver(rs=>{for(const r of rs){if(r.type==='attributes'){f.hrefChanges++;continue}for(const [kind,nodes]of[['filterAdded',r.addedNodes],['filterRemoved',r.removedNodes]])for(const n of nodes){if(n===root)f.rootRemoved++;if(n instanceof Element)for(const x of [...(n.matches('filter')?[n]:[]),...n.querySelectorAll('filter')])f[kind].push(x.id)}}});
    f.observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['href']});
    return true;
  })()`)
}

const geometryExpression = page => `(()=>{
 const t=window.flickerTrace,root=t.root,r=root.getBoundingClientRect();
 const box=(e,pad=8)=>{const b=e.getBoundingClientRect();return{x:Math.max(0,b.x-pad),y:Math.max(0,b.y-pad),width:Math.min(1440,b.right+pad)-Math.max(0,b.x-pad),height:Math.min(1000,b.bottom+pad)-Math.max(0,b.y-pad)}};
 const inView=e=>{const b=e.getBoundingClientRect();return b.width>8&&b.height>8&&b.top>r.top+15&&b.bottom<Math.min(r.bottom,1000)-15&&b.left>=r.left&&b.right<=Math.min(r.right,1440)};
 const controls=[...root.querySelectorAll('input,select,button,textarea')].filter(inView).map(e=>{const b=e.getBoundingClientRect();return{x:b.x+b.width/2,y:b.y+b.height/2}});
 const regions=[{name:'static-title',box:box(t.title,16)}],charts=[];
 if(${JSON.stringify(page)}==='cases'){
   const labels=[...root.querySelectorAll('[data-testid^="case-pick-"]')].map(e=>e.closest('.group')?.querySelector('span[title]')).filter(e=>e&&inView(e)).slice(0,5);
   if(labels.length<2)throw Error('At least 2 visible case text rows required');
   for(const [i,e]of labels.entries())regions.push({name:'case-row-'+i,box:box(e,10)});
 }else if(${JSON.stringify(page)}==='quick'){
   for(const e of [...root.querySelectorAll('label')].filter(inView).slice(0,4))regions.push({name:'label-'+regions.length,box:box(e,10)});
 }else{
   for(const [i,id]of ['monitor-live-cpu-chart','monitor-live-memory-chart','monitor-live-breakdown'].entries()){
     const chart=document.querySelector('[data-testid="'+id+'"]'),heading=chart?.querySelector('.font-semibold');
     if(!chart||!heading||!inView(heading))throw Error('Real chart title outside screenshot: '+id);
     const b=chart.getBoundingClientRect();
     regions.push({name:'chart-title-'+id,box:box(heading,8)});
     charts.push({x:b.x+b.width*.5,y:Math.min(940,b.y+Math.min(b.height*.6,145)),same:chart===t.chartRoots[i]});
   }
 }
 const scrolls=[...root.querySelectorAll('*')].filter(e=>e.scrollHeight>e.clientHeight+30&&/auto|scroll/.test(getComputedStyle(e).overflowY)&&inView(e));
 const scroller=(${JSON.stringify(page)}==='quick'?root.querySelector('#quick-body'):null)||scrolls.at(-1)||root,b=scroller.getBoundingClientRect();
 const filters=[...document.querySelectorAll('svg defs filter')],options=[...document.querySelectorAll('[data-liquid-option-glass]')];
 const owners=[...document.querySelectorAll('[data-slot="card"],[data-slot="dialog-content"],[data-slot="select-content"],[data-slot="sheet-content"],.glass-panel,.glass-card,[role="listbox"]'),...options];
 const orphans=filters.filter(f=>!owners.some(e=>e.style.getPropertyValue('--liquid-refraction').includes('#'+f.id))).map(f=>f.id);
 return{root:{x:r.x,y:r.y,width:r.width,height:r.height},materialPatch:{x:r.x+r.width*.55,y:r.y+14,width:24,height:10},regions,controls,charts,scroll:{x:Math.min(1410,b.right-50),y:Math.min(950,b.y+b.height*.6)},sameRoot:root===${panelExpression(page)},sameTitle:t.title===root.querySelector('[data-slot="dialog-title"],[data-slot="card-title"]'),connected:root.isConnected&&t.title.isConnected&&charts.every(c=>c.same),optionFilters:{definitions:filters.length,options:options.length,orphans}};
})()`

async function capture(page, index, phase, dir, reference) {
  const geometry = await ev(geometryExpression(page))
  const screenshot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  const png = Buffer.from(screenshot.data, 'base64'), image = pixels(png)
  const counts = geometry.regions.map(region => ({ name: region.name, pixels: whitePixels(image, region.box), box: region.box }))
  const title = counts.find(c => c.name === 'static-title').pixels
  const body = counts.filter(c => c.name !== 'static-title').reduce((n, c) => n + c.pixels, 0)
  const missingCharts = reference ? counts.filter(c => c.name.startsWith('chart-title-') && c.pixels < Math.max(12, reference.regionPixels[c.name] * .15)).map(c => c.name) : []
  const failed = reference && (title < Math.max(12, reference.title * .15) || (reference.body > 60 && body < Math.max(12, reference.body * .12)) || missingCharts.length > 0)
  const frame = { index, phase, at: Date.now(), title, body, materialLuma:materialLuma(image,geometry.materialPatch),failed: !!failed, missingCharts, stable: geometry.sameRoot && geometry.sameTitle && geometry.connected, optionFilters: geometry.optionFilters, counts }
  if (SAVE_ALL || failed || index < 0 || index === 0 || index === FRAME_COUNT - 1) {
    frame.file = (index < 0 ? 'reference-' + (-index) : String(index).padStart(3, '0')) + (failed ? '-FAIL' : '') + '.png'
    await writeFile(join(dir, frame.file), png)
  }
  return frame
}

async function runPage(page) {
  const dir = join(OUTPUT, page); await mkdir(dir, { recursive: true }); await setup(page)
  const referenceFrames = []
  for (let i = 0; i < 3; i++) { referenceFrames.push(await capture(page, -1 - i, 'reference', dir)); await sleep(80) }
  const reference = { title: Math.max(...referenceFrames.map(f => f.title)), body: Math.max(...referenceFrames.map(f => f.body)), regionPixels: {} }
  for (const frame of referenceFrames) for (const c of frame.counts) reference.regionPixels[c.name] = Math.max(reference.regionPixels[c.name] || 0, c.pixels)
  if (reference.title < 50) throw Error(page + ': initial title pixels insufficient; invalid test region')
  if (page === 'cases' && reference.body < 100) throw Error('Initial case content pixels insufficient')
  if (page === 'monitor' && Object.entries(reference.regionPixels).filter(([name]) => name.startsWith('chart-title-')).some(([, count]) => count < 30)) throw Error('Initial real chart heading pixels insufficient')
  // 单独覆盖静置时的周期闪动，不能仅用低阈值的正文丢失判据冒充材质稳定。
  const idleFrames=[],idleStart=Date.now()
  for(let i=0;i<40;i++){idleFrames.push(await capture(page,FRAME_COUNT+i,'steady-idle',dir,reference));await sleep(250)}
  const idleDuration=Date.now()-idleStart,idleLuma=idleFrames.map(f=>f.materialLuma)
  const idleBrightnessRange=Math.max(...idleLuma)-Math.min(...idleLuma)
  const frames = [], hoverEnd = Math.ceil(FRAME_COUNT * .5), controlsEnd = Math.ceil(FRAME_COUNT * .65), exitEnd = Math.ceil(FRAME_COUNT * .8)
  const base = (await ev(geometryExpression(page))).root
  for (let i = 0; i < FRAME_COUNT; i++) {
    const g = await ev(geometryExpression(page))
    let phase, point
    if (i < hoverEnd) {
      phase = 'enter-hover'
      // 与红跑probe的40..79帧相同网格，覆盖标题空白、分组、列表和控件。
      const j = 40 + i
      point = { x: Math.min(1420, base.x + Math.min(base.width - 35, 200 + (j % 20) * 32)), y: Math.min(970, base.y + Math.min(base.height - 35, 100 + (j % 11) * 40)) }
      if (page === 'monitor') {
        const chartPoint = g.charts[(i % 4) - 1]
        point = i % 4 === 0 ? { x: base.x + base.width * .7, y: base.y + 15 } : { x: chartPoint.x, y: chartPoint.y }
      }
    } else if (i < controlsEnd) {
      phase = 'within-controls'
      point = g.controls[(i - hoverEnd) % Math.max(1, g.controls.length)] || { x: base.x + base.width * .7, y: base.y + 15 }
    } else if (i < exitEnd) {
      phase = 'leave-reenter'
      point = i % 2 ? { x: 2, y: 2 } : { x: base.x + base.width * .7, y: base.y + 15 }
    } else {
      phase = 'scroll'
      point = g.scroll
      // monitor图表卡没有内部列表：主滚动区小幅来回，保证三个参照标题仍在视口。
      if (i % 3 === 0) await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY: page === 'monitor' ? (Math.floor(i / 3) % 2 ? 18 : -18) : i < (exitEnd + FRAME_COUNT) / 2 ? 90 : -90 })
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
    frames.push(await capture(page, i, phase, dir, reference))
    await sleep(80)
  }
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
  // 常态玻璃按可见性持有资源；退出只停止回弹，不重建或回收可见选项。
  await wait(`!document.querySelector('[data-liquid-option-motion]')`)
  const trace = await ev(`(()=>{const t=window.flickerTrace;t.observer.disconnect();return{caseOpening:window.caseOpeningFrames,duration:performance.now()-t.start,filterAdded:t.filterAdded,filterRemoved:t.filterRemoved,hrefChanges:t.hrefChanges,rootRemoved:t.rootRemoved,initialFilters:t.filterIds,initialSurfaceFilters:t.surfaceFilters,finalSurfaceFilters:[...document.querySelectorAll('[data-slot=card],[data-slot=dialog-content],[data-slot=select-content],[data-slot=sheet-content],.glass-panel,.glass-card,[role=listbox]')].filter(e=>!e.dataset.liquidOptionGlass&&e.style.getPropertyValue('--liquid-refraction')).map(e=>e.style.getPropertyValue('--liquid-refraction')),finalFilters:[...document.querySelectorAll('svg defs filter')].map(e=>e.id),polls:window.flickerClock.polls.slice(t.pollStart),presented:window.flickerClock.presented.slice(t.presentStart),input:window.flickerClock.input.slice(t.inputStart),unexpected:window.appearanceFixture.unexpected}})()`)
  const uniquePresented = trace.presented.filter((v, i, a) => !i || v.index !== a[i - 1].index)
  const cadence = { polls: trace.polls.length, displayed: uniquePresented.length, medianPollMs: median(gaps(trace.polls)), medianDisplayMs: median(gaps(uniquePresented.map(v => v.t))) }
  const checks = {
    frames: frames.length >= 40,
    ...(page === 'cases' ? { firstVisibleListComplete: trace.caseOpening.length>0&&trace.caseOpening.every(n=>n===180) } : {}),
    staticMaterial: idleFrames.length===40&&idleDuration>=10000&&idleBrightnessRange<.02&&idleFrames.every(f=>!f.failed&&f.stable),
    actualTextPixels: frames.every(f => !f.failed),
    domIdentity: frames.every(f => f.stable) && trace.rootRemoved === 0,
    filterIdentity: trace.initialSurfaceFilters.length>0 && trace.initialSurfaceFilters.every(ref=>ref.includes('url(')) && trace.hrefChanges === 0 && JSON.stringify(trace.initialSurfaceFilters) === JSON.stringify(trace.finalSurfaceFilters),
    optionLayersBounded: frames.every(f => f.optionFilters.orphans.length === 0 && f.optionFilters.definitions <= trace.initialSurfaceFilters.length + f.optionFilters.options),
    onlyExpectedInput: trace.input.every(e => !e.trusted),
    isolatedMock: trace.unexpected.length === 0,
    ...(page === 'monitor' ? { sampling4Hz: cadence.polls >= 20 && cadence.medianPollMs >= 200 && cadence.medianPollMs <= 350, display4Hz: cadence.displayed >= 16 && cadence.medianDisplayMs >= 200 && cadence.medianDisplayMs <= 350 } : {}),
  }
  const result = { page, passed: Object.values(checks).every(Boolean), checks, reference, referenceFrames, frames, idleFrames,idleDuration,idleBrightnessRange,cadence, trace }
  await writeFile(join(dir, 'result.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify({ page, passed: result.passed, checks, missingTextFrames: frames.filter(f => f.failed).map(f => f.index), cadence }))
  return result
}

let fatal = null, browser = null, gpu = null
try {
  browser = await send('Browser.getVersion')
  gpu = await hardwareGpuInfo()
  await writeFile(join(OUTPUT, 'gpu-info.json'), JSON.stringify(gpu, null, 2))
  if (!gpu.passed) throw Error('GPU专项拒绝无头、disable-gpu、软件renderer或无法确认的硬件合成：' + JSON.stringify({ renderer: gpu.renderer, headed: gpu.headed, disabled: gpu.disabled, compositing: gpu.compositing }))
  await send('Page.enable'); await send('Runtime.enable'); await send('LayerTree.enable')
  // 本专项测前台材质，不测后台节流；自有测试页明确置前并保持逻辑可见。
  await send('Page.bringToFront')
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
  // Repeated isolated builds replace hashed assets; never pair a cached index with a new build.
  await send('Network.enable')
  await send('Network.setCacheDisabled', { cacheDisabled: true })
  await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 2, mobile: false })
  await send('Page.addScriptToEvaluateOnNewDocument', { source: fixture + instrumentation })
  for (const page of PAGES) results.push(await runPage(page))
} catch (e) {
  fatal = e.stack || e.message
  try { const s = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); await writeFile(join(OUTPUT, 'fatal.png'), Buffer.from(s.data, 'base64')) } catch {}
} finally {
  const resourceChecks = { documentLoaded: loadedResources.some(r => r.type === 'Document'), scriptLoaded: loadedResources.some(r => r.type === 'Script'), stylesheetLoaded: loadedResources.some(r => r.type === 'Stylesheet'), allHttp2xx: loadedResources.every(r => r.status >= 200 && r.status < 300), noLoadFailures: failedResources.length === 0 }
  const resourceEvidence = { passed: Object.values(resourceChecks).every(Boolean), cacheDisabled: true, checks: resourceChecks, loadedResources, failedResources }
  await writeFile(join(OUTPUT, 'loaded-resources.json'), JSON.stringify(resourceEvidence, null, 2))
  const summary = { passed: !!gpu?.passed && resourceEvidence.passed && !fatal && !errors.length && !blocked.length && results.length === PAGES.length && results.every(r => r.passed), app: APP, cdp: CDP, viewport: { width: 1440, height: 1000, dpr: 2 }, frameCount: FRAME_COUNT, browser, gpu, resources: resourceEvidence, pages: results.map(({ frames, trace, referenceFrames, ...r }) => r), errors, blocked, fatal, layers, trueDeviceChecks: 0 }
  await writeFile(join(OUTPUT, 'summary.json'), JSON.stringify(summary, null, 2))
  await fetch(CDP + '/json/close/' + target.id).catch(() => {})
  ws.close()
  console.log(JSON.stringify({ passed: summary.passed, output: OUTPUT, fatal }))
  if (!summary.passed) process.exitCode = 1
}
