import { requiredUiUrl } from './isolated-ui.mjs'
// 独立实时性能监测浏览器回归。全部 API 由夹具接管，额外拦截所有漏出的 API / 外部网络请求。
// 运行：SP_PLATFORM_UI_CHECK_SCRIPT="$PWD/tools/apitest-verify/monitor-ui-check.mjs" \
//       SP_PLATFORM_UI_PORT=18909 SP_PLATFORM_UI_CDP_PORT=9355 bash tools/apitest-verify/run-platform-ui.sh
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const APP = requiredUiUrl('SP_APP_URL')
const CDP = requiredUiUrl('SP_CDP')
const OUTPUT = process.env.SP_OUTPUT_DIR || '/tmp/sudpanel-monitor-ui'
for (const raw of [APP, CDP]) {
  const u = new URL(raw)
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || ['18790', '9222', '9223'].includes(u.port)) throw Error('必须使用独立本机静态服务与独立 Chrome')
}
await mkdir(OUTPUT, { recursive: true })
const target = await (await fetch(CDP + '/json/new?about:blank', { method: 'PUT' })).json()
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
let next = 0, scriptId, fixtureState
const pending = new Map(), checks = [], exceptions = [], blocked = [], fixtureSessions = []
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++next
  const timer = setTimeout(() => { pending.delete(id); reject(Error('CDP deadline ' + method)) }, 15000)
  pending.set(id, message => { clearTimeout(timer); message.error ? reject(Error(JSON.stringify(message.error))) : resolve(message.result) })
  ws.send(JSON.stringify({ id, method, params }))
})
ws.addEventListener('message', event => {
  const message = JSON.parse(event.data)
  if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text)
  if (message.method === 'Fetch.requestPaused') {
    const { requestId, request } = message.params
    const url = new URL(request.url)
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
const wait = async (expression, timeout = 15000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { if (await ev(`Boolean(${expression})`)) return; await sleep(70) }
  throw Error('UI deadline ' + expression + '\n' + await ev('document.body.innerText.slice(-4500)'))
}
const click = async selector => {
  const point = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('missing control '+${JSON.stringify(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`)
  for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point })
  await ev('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
}
const check = async (name, expression) => {
  const detail = typeof expression === 'string' ? await ev(expression) : expression
  const passed = !!detail
  checks.push({ name, passed })
  console.log((passed ? 'PASS ' : 'FAIL ') + name)
}
const shot = async name => {
  // 应用在固定高度 main 内滚动；captureBeyondViewport 无法绕过其裁切，按真实可见区域分段采集。
  await ev(`document.querySelector('[data-testid="monitor-live-monitor"]').scrollIntoView({block:'start'})`)
  await ev('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
  const capture = async suffix => {
    const clip = await ev(`(()=>{const r=document.querySelector('[data-testid="monitor-live-monitor"]').getBoundingClientRect(),x=Math.max(0,r.x),y=Math.max(0,r.y);return {x,y,width:Math.min(r.right,innerWidth)-x,height:Math.min(r.bottom,innerHeight)-y,scale:1}})()`)
    const result = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, clip })
    await writeFile(join(OUTPUT, name + suffix + '.png'), Buffer.from(result.data, 'base64'))
  }
  await capture('')
  if (await ev(`document.querySelector('[data-testid="monitor-live-monitor"]').getBoundingClientRect().bottom>innerHeight`)) {
    await ev(`document.querySelector('[data-testid="monitor-live-monitor"]').lastElementChild.scrollIntoView({block:'end'})`)
    await ev('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
    await capture('-bottom')
  }
}
// 只允许本功能独立启停。其余 POST/PUT/DELETE 一律记录并拒绝；不运行 Java、ADB 或业务接口。
const fixture = String.raw`(()=>{
  const f=window.monitorFixture={sessionId:null,status:'IDLE',count:0,totalSamples:0,evictedSamples:0,device:'',packageName:'',sampleIntervalMs:250,stateCalls:0,startCalls:0,stopCalls:0,optionsCalls:0,calls:[],writes:[],unexpected:[],missing:false,missingIndices:[],cores:null,axisMissing:false,autoAdvance:false,startMode:'normal',holdStart:false,releases:[],failRead:false,baseTime:Date.now()-4000};
  const preset=JSON.parse(sessionStorage.getItem('__monitor_ui_preset')||'null');if(preset)Object.assign(f,preset);
  const reply=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});
  f.sample=index=>{const absent=f.missing||f.missingIndices.includes(index);return {index,sample:{tsMillis:f.baseTime+index*1000,pssKb:absent?null:256*1024+index*1024,rssKb:absent?null:512*1024+index*1024,cpuPercent:absent?null:80+index*80,cpuCores:f.cores??(index===0?8:index===1?4:8),threadCount:30,wsThreadCount:2,netConnections:3,javaHeapKb:absent?null:16*1024+index*1024,nativeHeapKb:absent?null:64*1024+index*1024,graphicsKb:absent?null:32*1024+index*1024,codeKb:absent?null:8*1024,privateOtherKb:absent?null:16*1024,systemKb:absent?null:24*1024,quality:{intervalMs:index?1000:null,offsetMs:f.axisMissing?null:(index===0?0:index===1?1000:4000+(index-2)*1000),durationMs:100,sources:{pss:{status:absent?'DENIED':'OK',source:'MOCK'},cpu:{status:absent?'DENIED':'OK',source:'MOCK'}}}}}};
  f.snapshot=()=>({sessionId:f.sessionId,status:f.status,device:f.device,packageName:f.packageName,pid:f.sessionId?12345:null,sampleIntervalMs:f.sampleIntervalMs,startedAt:f.sessionId?f.baseTime:null,updatedAt:Date.now(),message:f.status==='WAIT_DEVICE'?'MOCK_WAIT_DEVICE':f.status==='WAIT_APP'?'MOCK_WAIT_APP':'MOCK_MONITOR_STATE',liveSampling:f.sessionId?{streamId:f.sessionId,state:['STOPPED','ERROR'].includes(f.status)?'FINISHED':f.status==='STARTING'?'PREPARING':'SAMPLING',sampleIntervalMs:f.sampleIntervalMs,capacity:300,totalSamples:f.totalSamples,evictedSamples:f.evictedSamples,samples:Array.from({length:f.count},(_,i)=>f.sample(f.evictedSamples+i))}:null});
  f.newSession=body=>Object.assign(f,{sessionId:'monitor-session-'+f.startCalls,status:'STARTING',device:body.device,packageName:body.packageName,sampleIntervalMs:body.sampleIntervalMs,count:0,totalSamples:0,evictedSamples:0,missing:false,missingIndices:[],cores:null,axisMissing:false,baseTime:Date.now()});
  window.fetch=async(input,init)=>{
    const url=new URL(typeof input==='string'?input:input.url,location.href),p=url.pathname,m=(init?.method||'GET').toUpperCase();
    f.calls.push({p,m});
    if(url.origin!==location.origin||!p.startsWith('/api/')){f.unexpected.push({p,m});throw Error('FIXTURE_BLOCKED_EXTERNAL_OR_NON_API')}
    if(p==='/api/monitor/start'&&m==='POST'){
      f.startCalls++;
      const body=JSON.parse(init.body||'{}');
      if(f.startMode==='409')return reply({message:'MOCK_CONFLICT_ALREADY_ACTIVE'},409);
      f.newSession(body);
      if(f.startMode==='abort'){f.status='RUNNING';f.count=3;f.totalSamples=3;throw new DOMException('MOCK_RESPONSE_TIMEOUT','AbortError')}
      if(f.holdStart)await new Promise(resolve=>f.releases.push(resolve));
      return reply(f.snapshot());
    }
    if(/^\/api\/monitor\/[^/]+\/stop$/.test(p)&&m==='POST'){
      f.stopCalls++; f.status='STOPPING';return reply(f.snapshot());
    }
    if(m!=='GET'){f.writes.push({p,m});return reply({message:'FIXTURE_REJECTS_OTHER_WRITES'},409)}
    if(p==='/api/monitor') {f.stateCalls++;if(f.autoAdvance&&f.status==='RUNNING'){f.totalSamples++;if(f.count<300)f.count++;else f.evictedSamples++}if(f.failRead)throw Error('MOCK_MONITOR_READ_INTERRUPTED');return reply(f.snapshot())}
    if(p==='/api/monitor/options'){f.optionsCalls++;return reply({defaultPackage:'com.example.mockgame',packages:['com.example.mockgame','com.example.another']})}
    if(p==='/api/appearance'&&m==='GET')return reply({revision:0,configured:false,settings:{schemaVersion:1,mode:'dark',backgroundA:'#93c5fd',backgroundB:'#f9a8d4',accent:'#2563eb',surfaceOpacity:45,blur:20,radius:24,shadow:45,reducedEffects:false}});
    if(p==='/api/meta')return reply({name:'sud-panel',version:'isolated-monitor'});
    if(p==='/api/devices')return reply([{serial:'MOCK-MONITOR-DEVICE',model:'Fixture',status:'device'},{serial:'MOCK-SECOND-DEVICE',model:'Fixture2',status:'device'}]);
    if(p==='/api/perf/games'||p==='/api/perf/runs'||p==='/api/perf/runs/active'||p==='/api/apitest/cases'||p==='/api/apitest/batches'||p==='/api/runs'||p==='/api/points'||p==='/api/configs')return reply([]);
    if(p==='/api/perf/runs/page')return reply({items:[],hasMore:false,nextCursor:null});
    if(p==='/api/perf/ai-room'||p==='/api/perf/options')return reply({});
    f.unexpected.push({p,m});return reply({message:'UNHANDLED_FIXTURE '+p},404);
  };
  window.WebSocket=class{constructor(){f.unexpected.push({p:'WebSocket',m:'CONNECT'});throw Error('FIXTURE_BLOCKED_WEBSOCKET')}};
  window.EventSource=class{constructor(){f.unexpected.push({p:'EventSource',m:'CONNECT'});throw Error('FIXTURE_BLOCKED_EVENTSOURCE')}};
})()`

// 约定：独立入口 #/monitor；测试面板与控件属性仅帮助定位，数值与 SVG 均按实际渲染断言。
const page = '[data-testid="monitor-page"]'
const panel = '[data-testid="monitor-live-monitor"]'
const metricText = name => `document.querySelector('[data-testid="monitor-live-${name}"]')?.textContent`
const countIs = count => `document.querySelector(${JSON.stringify(panel)})?.getAttribute('data-live-count')==='${count}'`
const curve = name => `document.querySelector('[data-testid="monitor-live-${name}-chart"] .recharts-line-curve')`
const stateText = `document.querySelector('[data-testid="monitor-state"]')?.textContent`
const starts = 'window.monitorFixture.startCalls'
const field = name => `[data-testid="${name === 'pause' ? 'monitor-live-pause' : 'monitor-' + name}"]`
const disabled = name => `document.querySelector(${JSON.stringify(field(name))})?.disabled===true`
const clickControl = name => click(field(name))
const pollNext = async work => {
  const previous = await ev('window.monitorFixture.stateCalls')
  if (work) await ev(work)
  await wait(`window.monitorFixture.stateCalls>${previous}`)
  await sleep(100)
}
const navigate = async label => {
  const expression = `[...document.querySelectorAll('[data-sidebar="menu-button"]')].find(e=>e.querySelector('span')?.textContent===${JSON.stringify(label)})`
  await wait(`!!(${expression})`)
  await ev(`(${expression}).click()`)
}
const fill = async (name, value) => ev(`(()=>{const e=document.querySelector(${JSON.stringify(field(name))});if(!e)throw Error('missing field');const setter=Object.getOwnPropertyDescriptor(e.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype,'value').set;setter.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event(e.tagName==='SELECT'?'change':'input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}))})()`)
try {
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1080, deviceScaleFactor: 1, mobile: false })
  scriptId = (await send('Page.addScriptToEvaluateOnNewDocument', { source: fixture })).identifier
  await send('Page.navigate', { url: APP + '#/dashboard' })
  await wait('document.body.innerText.includes("设备状态")')
  await check('首页展示独立实时性能监测入口', `[...document.querySelectorAll('button,a,[role=button]')].some(e=>e.textContent.includes('实时性能监测')&&!e.hasAttribute('data-sidebar'))`)
  await click('[role="button"][aria-label="实时性能监测"]')
  await wait(`location.hash==='#/monitor'&&!!document.querySelector(${JSON.stringify(page)})&&window.monitorFixture.stateCalls>0`)
  await check('首页入口直接打开独立监测页', `location.hash==='#/monitor'&&${starts}===0`)
  await navigate('首页')
  await wait('location.hash.includes("dashboard")')
  await navigate('实时性能监测')
  await wait(`location.hash==='#/monitor'`)
  await check('通过独立侧栏进入 monitor，未创建任何性能任务', `window.monitorFixture.calls.every(c=>!(c.p.startsWith('/api/perf/')&&c.m!=='GET'))&&${starts}===0`)
  await wait(`document.querySelector(${JSON.stringify(field('package'))})?.value==='com.example.mockgame'`)
  await check('独立包名支持候选和手工填写，默认250ms且保留1/2/5秒选项', `!!document.querySelector(${JSON.stringify(field('package'))}).getAttribute('list')&&document.querySelector(${JSON.stringify(field('interval'))}).value==='250'&&[...document.querySelector(${JSON.stringify(field('interval'))}).options].map(e=>e.value).join(',')==='250,1000,2000,5000'`)
  await check('首点前实测频率未知，不把目标4Hz当成实测值', `document.querySelector('[data-testid="monitor-actual-interval"]')?.textContent==='待取得相邻采样点'&&document.querySelector('[data-testid="monitor-actual-rate"]')?.textContent==='—'`)
  await fill('package','com.example.manualgame')
  await fill('interval','250')
  await ev('window.monitorFixture.holdStart=true')
  await ev(`document.querySelector(${JSON.stringify(field('start'))}).click();document.querySelector(${JSON.stringify(field('start'))}).click()`)
  await wait(`${starts}===1`)
  await check('开始请求飞行中防重复点击，设备与包名采样间隔均锁定', `${starts}===1&&${disabled('start')}&&${disabled('device')}&&${disabled('package')}&&${disabled('interval')}`)
  await ev('window.monitorFixture.holdStart=false;window.monitorFixture.releases.splice(0).forEach(release=>release())')
  await wait(`${stateText}?.includes('准备')||${stateText}?.includes('启动')`)
  await check('独立开始实际发送所选设备包名和250ms间隔，不需要游戏队列与圈数', `window.monitorFixture.device==='MOCK-MONITOR-DEVICE'&&window.monitorFixture.packageName==='com.example.manualgame'&&window.monitorFixture.sampleIntervalMs===250&&window.monitorFixture.count===0`)
  await pollNext("Object.assign(window.monitorFixture,{status:'RUNNING',count:3,totalSamples:3})")
  await wait(countIs(3))
  const fourHzReadStart = await ev('window.monitorFixture.stateCalls')
  await sleep(1000)
  await check('独立面板250ms刷新，1秒内约4次状态读取且无请求风暴', `window.monitorFixture.stateCalls-${fourHzReadStart}>=3&&window.monitorFixture.stateCalls-${fourHzReadStart}<=6`)
  await check('采样较慢时如实显示1000ms及1.00次每秒，不冒充目标4Hz', `document.querySelector('[data-testid="monitor-actual-interval"]')?.textContent==='1000ms'&&document.querySelector('[data-testid="monitor-actual-rate"]')?.textContent==='1.00次/秒'`)
  await check('CPU整机与单核口径正确，单核允许超过100%', `${metricText('cpu-system')}==='30.0 %'&&${metricText('cpu-single')}==='240.0 %'`)
  await check('总PSS与RSS展示实际值', `${metricText('pss')}==='258.0 MB'&&${metricText('rss')}==='514.0 MB'`)
  await check('六项内存细分与当前结果分析口径一致', `${metricText('java')}==='18.0 MB'&&${metricText('native')}==='66.0 MB'&&${metricText('graphics')}==='34.0 MB'&&${metricText('code')}==='8.0 MB'&&${metricText('other')}==='16.0 MB'&&${metricText('system')}==='24.0 MB'`)
  await wait(`${curve('cpu')}&&${curve('memory')}&&${curve('breakdown')}`)
  await check('实际绘制CPU一条、总内存两条、内存分项六条SVG曲线', `document.querySelectorAll('[data-testid="monitor-live-cpu-chart"] .recharts-line-curve').length===1&&document.querySelectorAll('[data-testid="monitor-live-memory-chart"] .recharts-line-curve').length===2&&document.querySelectorAll('[data-testid="monitor-live-breakdown-chart"] .recharts-line-curve').length===6`)
  await check('三张图按真实0/1/4秒数值间距绘制', `['cpu','memory','breakdown'].every(name=>{const d=document.querySelector('[data-testid="monitor-live-'+name+'-chart"] .recharts-line-curve')?.getAttribute('d')||'';const xs=[...d.matchAll(/[ML]([-+0-9.]+),/g)].map(m=>Number(m[1]));return xs.length===3&&Math.abs((xs[1]-xs[0])/(xs[2]-xs[0])-0.25)<0.015})`)
  await check('CPU每一点依据自身在线核数换算', `(()=>{const d=${curve('cpu')}.getAttribute('d'),ys=[...d.matchAll(/[ML][-+0-9.]+,([-+0-9.]+)/g)].map(m=>Number(m[1]));return ys.length===3&&ys[1]<ys[2]})()`)
  await ev(`(()=>{const e=document.querySelector('[aria-label="实时 CPU 口径"]');e.value='cpuSingle';e.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await wait(`document.querySelector('[aria-label="实时 CPU 口径"]').value==='cpuSingle'&&Math.max(...[...document.querySelectorAll('[data-testid="monitor-live-cpu-chart"] .recharts-cartesian-axis-tick-value')].map(e=>Number(e.textContent)))>=240`)
  await check('切换单核口径会更新实际CPU图坐标', `Math.max(...[...document.querySelectorAll('[data-testid="monitor-live-cpu-chart"] .recharts-cartesian-axis-tick-value')].map(e=>Number(e.textContent)))>=240`)

  await clickControl('pause')
  const beforePause = await ev('window.monitorFixture.stateCalls')
  await pollNext('window.monitorFixture.count=4;window.monitorFixture.totalSamples=4')
  await check('暂停仅冻结画面，后台读取继续且不调用停止', `${countIs(3)}&&window.monitorFixture.stateCalls>${beforePause}&&window.monitorFixture.stopCalls===0&&document.querySelector(${JSON.stringify(field('pause'))}).textContent.includes('继续更新')`)
  await navigate('首页')
  await wait('location.hash.includes("dashboard")')
  await pollNext('window.monitorFixture.count=5;window.monitorFixture.totalSamples=5')
  await navigate('实时性能监测')
  await wait(`location.hash==='#/monitor'`)
  await check('切页面回来保持暂停状态和旧画面，采集没有停止', `${countIs(3)}&&document.querySelector(${JSON.stringify(field('pause'))}).textContent.includes('继续更新')&&window.monitorFixture.stopCalls===0`)
  await clickControl('pause')
  await wait(countIs(5))
  await check('继续更新立即接上后台最新窗口', `${metricText('cpu-single')}==='400.0 %'`)
  await pollNext('window.monitorFixture.missingIndices=[2]')
  await check('中间缺失点保持CPU、总内存和六分项断线', `(${curve('cpu')}?.getAttribute('d').match(/M/g)||[]).length===2&&(${curve('memory')}?.getAttribute('d').match(/M/g)||[]).length===2&&(${curve('breakdown')}?.getAttribute('d').match(/M/g)||[]).length===2`)
  await pollNext('window.monitorFixture.missing=true')
  await check('缺失指标显示未采到，不画成零线', `${['cpu-system','cpu-single','pss','rss','java','native','graphics','code','other','system'].map(name=>metricText(name)+"==='未采到'").join('&&')}&&!${curve('cpu')}&&!${curve('memory')}&&!${curve('breakdown')}`)
  await pollNext("Object.assign(window.monitorFixture,{missing:false,missingIndices:[],status:'WAIT_DEVICE'})")
  await check('设备断连明确等待重连且保留上次曲线，不假报正在采集', `${stateText}?.includes('设备')&&document.querySelector(${JSON.stringify(page)}).textContent.includes('保留')&&!!${curve('cpu')}`)
  await pollNext("window.monitorFixture.status='WAIT_APP'")
  await check('应用未启动显示等待应用而不是采集成功', `${stateText}?.includes('应用')&&document.querySelector(${JSON.stringify(page)}).textContent.includes('保留')`)
  await pollNext("window.monitorFixture.status='RUNNING';window.monitorFixture.failRead=true")
  await check('读取失败保留旧图并有错误提示', `document.querySelector(${JSON.stringify(page)}).textContent.includes('MOCK_MONITOR_READ_INTERRUPTED')&&!!${curve('cpu')}`)
  await pollNext('window.monitorFixture.failRead=false')
  await check('读取恢复后自动更新且不重复开始', `${starts}===1&&!document.querySelector(${JSON.stringify(page)}).textContent.includes('MOCK_MONITOR_READ_INTERRUPTED')`)
  await clickControl('stop')
  await wait('window.monitorFixture.stopCalls===1')
  await check('停止调用本会话独立停止API，STOPPING期间控件锁定', `${disabled('start')}&&${disabled('stop')}&&${disabled('device')}&&${disabled('package')}&&${stateText}?.includes('停止')`)
  await pollNext("window.monitorFixture.status='STOPPED'")
  await wait(`!(${disabled('start')})`)
  await check('停止后保留最后曲线，明确已停止，可再次开始', `${stateText}?.includes('停止')&&${countIs(5)}&&!!${curve('cpu')}&&!(${disabled('device')})&&!(${disabled('package')})`)
  await clickControl('pause')
  await check('后台已停止时暂停画面不会误报仍在继续采样', `${stateText}?.includes('已停止')&&document.querySelector(${JSON.stringify(panel)}).textContent.includes('不会改变后台监测的启停状态')&&!document.querySelector(${JSON.stringify(panel)}).textContent.includes('后台采样继续')`)
  await clickControl('pause')

  await shot('monitor-desktop')
  await send('Emulation.setDeviceMetricsOverride', { width: 420, height: 900, deviceScaleFactor: 1, mobile: false })
  await sleep(250)
  await check('窄窗口控件与三张图无横向溢出', `(()=>{const elements=[document.querySelector(${JSON.stringify(page)}),...document.querySelectorAll('[data-testid="monitor-live-cpu-chart"],[data-testid="monitor-live-memory-chart"],[data-testid="monitor-live-breakdown-chart"]')];return elements.every(e=>{const r=e.getBoundingClientRect();return r.left>=-1&&r.right<=innerWidth+1})})()`)
  await shot('monitor-narrow')
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1080, deviceScaleFactor: 1, mobile: false })
  // 视口切换后等待侧栏宽度过渡结束，避免鼠标点中旧坐标。
  await sleep(250)
  await wait(`!(${disabled('start')})`)
  await ev("window.monitorFixture.startMode='409'")
  await clickControl('start')
  await wait(`${starts}===2`)
  await pollNext()
  await check('409错误明确展示，控制POST不自动重发', `${starts}===2&&document.querySelector(${JSON.stringify(page)}).textContent.includes('MOCK_CONFLICT_ALREADY_ACTIVE')`)
  await ev("window.monitorFixture.startMode='abort'")
  await clickControl('start')
  await wait(`${starts}===3`)
  await pollNext()
  await wait(countIs(3))
  await check('开始响应超时后不重发POST，GET接管后台已启动会话', `${starts}===3&&window.monitorFixture.status==='RUNNING'&&document.querySelector(${JSON.stringify(panel)}).getAttribute('data-live-stream')==='monitor-session-3'&&${countIs(3)}`)
  await check('新会话未拼接旧图或暂停快照', `${metricText('cpu-single')}==='240.0 %'&&document.querySelector(${JSON.stringify(field('pause'))}).textContent.includes('暂停画面')`)
  await pollNext('window.monitorFixture.evictedSamples=100;window.monitorFixture.totalSamples=400;window.monitorFixture.count=300')
  await wait(countIs(300))
  await check('容量只保留最新300点并展示累计计数', `document.querySelector(${JSON.stringify(panel)}).getAttribute('data-live-last-index')==='399'&&document.querySelector(${JSON.stringify(page)}).textContent.includes('400')`)
  // 独立观察真实可见指标和SVG变化，不能用GET次数冒充屏幕更新。
  await ev(`(()=>{
    const panel=document.querySelector('[data-testid="monitor-live-monitor"]');
    const read=()=>({index:panel.getAttribute('data-live-last-index'),cpu:document.querySelector('[data-testid="monitor-live-cpu-single"]').textContent,pss:document.querySelector('[data-testid="monitor-live-pss"]').textContent,paths:['cpu','memory','breakdown'].map(n=>document.querySelector('[data-testid="monitor-live-'+n+'-chart"] .recharts-line-curve')?.getAttribute('d')||'')});
    const o=window.monitorDisplayObservation={baseline:read(),records:[],readStart:window.monitorFixture.stateCalls};
    let previous=o.baseline;
    o.observer=new MutationObserver(()=>{const next=read();if(next.index!==previous.index&&next.cpu!==previous.cpu&&next.pss!==previous.pss&&next.paths.every((d,i)=>d&&d!==previous.paths[i])){o.records.push({time:performance.now(),...next});previous=next}});
    o.observer.observe(panel,{subtree:true,attributes:true,childList:true,characterData:true});
    window.monitorFixture.autoAdvance=true;
  })()`)
  await sleep(1250)
  await ev('window.monitorFixture.autoAdvance=false;window.monitorDisplayObservation.observer.disconnect();delete window.monitorDisplayObservation.observer')
  await check('1.25秒内至少4次真实指标及CPU/总内存/分项SVG更新', 'window.monitorDisplayObservation.records.length>=4&&window.monitorDisplayObservation.records.every(r=>r.pss===(256+Number(r.index)).toFixed(1)+" MB")')
  await clickControl('pause')
  const pauseVisual = await ev(`(()=>({index:document.querySelector('[data-testid="monitor-live-monitor"]').getAttribute('data-live-last-index'),cpu:document.querySelector('[data-testid="monitor-live-cpu-single"]').textContent,pss:document.querySelector('[data-testid="monitor-live-pss"]').textContent,paths:['cpu','memory','breakdown'].map(n=>document.querySelector('[data-testid="monitor-live-'+n+'-chart"] .recharts-line-curve')?.getAttribute('d')||''),reads:window.monitorFixture.stateCalls}))()`)
  await ev('window.monitorFixture.autoAdvance=true')
  await sleep(1250)
  await ev('window.monitorFixture.autoAdvance=false')
  await check('4Hz后台读取期间暂停画面使可见指标及三图全部冻结', `(()=>{const before=${JSON.stringify(pauseVisual)},panel=document.querySelector('[data-testid="monitor-live-monitor"]');return window.monitorFixture.stateCalls-before.reads>=4&&panel.getAttribute('data-live-last-index')===before.index&&document.querySelector('[data-testid="monitor-live-cpu-single"]').textContent===before.cpu&&document.querySelector('[data-testid="monitor-live-pss"]').textContent===before.pss&&['cpu','memory','breakdown'].every((n,i)=>document.querySelector('[data-testid="monitor-live-'+n+'-chart"] .recharts-line-curve')?.getAttribute('d')===before.paths[i])})()`)
  await clickControl('pause')
  await check('所有控制调用仅属于独立 monitor，零 perf、ADB 或业务写', `window.monitorFixture.writes.length===0&&window.monitorFixture.calls.filter(c=>c.m!=='GET').every(c=>c.p==='/api/monitor/start'||(c.p.startsWith('/api/monitor/')&&c.p.endsWith('/stop')))`)
  await check('夹具没有未处理API或外部连接', 'window.monitorFixture.unexpected.length===0')
  await check('没有漏出实际API或外网请求', blocked.length===0)
  await check('没有未捕获页面异常', exceptions.length===0)
  fixtureSessions.push(await ev('(()=>{const f=window.monitorFixture;return {calls:f.calls,writes:f.writes,unexpected:f.unexpected,stateCalls:f.stateCalls,startCalls:f.startCalls,stopCalls:f.stopCalls,displayObservation:window.monitorDisplayObservation}})()'))
  // 新文档直达路由；独立入口不能依赖曾经打开性能测试页。
  await ev(`sessionStorage.setItem('__monitor_ui_preset',JSON.stringify({sessionId:'external-monitor-session',status:'RUNNING',device:'MOCK-MONITOR-DEVICE',packageName:'com.example.external',count:3,totalSamples:3}))`)
  // Page.navigate 到相同 hash URL 仅触发文档内导航；显式 reload 才能验证新文档接管。
  await send('Page.reload', { ignoreCache: true })
  await wait(`!!document.querySelector(${JSON.stringify(page)})&&window.monitorFixture.stateCalls>0&&${countIs(3)}`)
  await check('新文档直接打开monitor路由，GET接管独立活跃会话而不启动PerfRun', `location.hash==='#/monitor'&&${starts}===0&&window.monitorFixture.calls.every(c=>!c.p.startsWith('/api/perf/runs/'))&&document.querySelector(${JSON.stringify(panel)}).getAttribute('data-live-stream')==='external-monitor-session'&&${disabled('device')}&&${disabled('package')}`)
} catch (error) {
  checks.push({name:'专项完整执行',passed:false})
  console.error(error.stack||error)
} finally {
  try {fixtureState=await ev('(()=>{const f=window.monitorFixture;return f?{calls:f.calls,writes:f.writes,unexpected:f.unexpected,stateCalls:f.stateCalls,startCalls:f.startCalls,stopCalls:f.stopCalls}:null})()')}catch{}
  try {if(scriptId)await send('Page.removeScriptToEvaluateOnNewDocument',{identifier:scriptId})}catch{}
  try {await ev('window.monitorFixture?.releases.splice(0).forEach(release=>release())')}catch{}
  try {await send('Fetch.disable')}catch{}
  ws.close()
  await fetch(CDP+'/json/close/'+target.id).catch(()=>{})
}
const failed=checks.filter(item=>!item.passed).length
const summary={total:checks.length,passed:checks.length-failed,failed,checks,exceptions,blocked,fixtureState,fixtureSessions,trueDeviceChecks:0,apiMode:'independent-monitor-browser-fixture'}
await writeFile(join(OUTPUT,'monitor-ui-summary.json'),JSON.stringify(summary,null,2))
console.log(`独立实时性能监测 UI：${summary.passed}/${summary.total}，失败 ${failed}`)
process.exitCode=failed?1:0
