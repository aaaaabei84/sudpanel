import { requiredUiUrl } from './isolated-ui.mjs'
// 独立实时监测保存、清空、历史和悬浮时间回归；全部 API 由本机夹具接管。
// 运行：SP_PLATFORM_UI_CHECK_SCRIPT="$PWD/tools/apitest-verify/monitor-records-ui-check.mjs" \
//       SP_PLATFORM_UI_PORT=18909 SP_PLATFORM_UI_CDP_PORT=9355 bash tools/apitest-verify/run-platform-ui.sh
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const APP = requiredUiUrl('SP_APP_URL')
const CDP = requiredUiUrl('SP_CDP')
const OUTPUT = process.env.SP_OUTPUT_DIR || '/tmp/sudpanel-monitor-records-ui'
for (const raw of [APP, CDP]) {
  const u = new URL(raw)
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || ['18790', '9222', '9223'].includes(u.port)) throw Error('必须使用独立本机静态服务与独立 Chrome')
}
await mkdir(OUTPUT, { recursive: true })
const target = await (await fetch(CDP + '/json/new?about:blank', { method: 'PUT' })).json()
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
let next = 0, scriptId, fixtureState
const pending = new Map(), checks = [], exceptions = [], blocked = []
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
// 只接管独立 monitor 的控制及历史接口，其余写请求拒绝；不会连接手机、数据库或业务服务。
const fixture = String.raw`(()=>{
  const f=window.monitorFixture={sessionId:'monitor-records-fixture',status:'RUNNING',count:300,totalSamples:701,evictedSamples:401,device:'MOCK-MONITOR-DEVICE',packageName:'com.fixture.records',sampleIntervalMs:250,stateCalls:0,startCalls:0,stopCalls:0,optionsCalls:0,calls:[],writes:[],unexpected:[],missing:false,missingIndices:[],cores:null,axisMissing:false,autoAdvance:false,startMode:'normal',holdStart:false,releases:[],failRead:false,baseTime:new Date(2026,9,20,14,25,30,125).getTime()};
  const preset=JSON.parse(sessionStorage.getItem('__monitor_ui_preset')||'null');if(preset)Object.assign(f,preset);
  const reply=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});
  f.sample=index=>{const absent=f.missing||f.missingIndices.includes(index);return {index,sample:{tsMillis:f.baseTime+index*1000,pssKb:absent?null:256*1024+index*1024,rssKb:absent?null:512*1024+index*1024,cpuPercent:absent?null:80+index*80,cpuCores:f.cores??(index===0?8:index===1?4:8),threadCount:30,wsThreadCount:2,netConnections:3,javaHeapKb:absent?null:16*1024+index*1024,nativeHeapKb:absent?null:64*1024+index*1024,graphicsKb:absent?null:32*1024+index*1024,codeKb:absent?null:8*1024,privateOtherKb:absent?null:16*1024,systemKb:absent?null:24*1024,quality:{intervalMs:index?1000:null,offsetMs:f.axisMissing?null:(index===0?0:index===1?1000:4000+(index-2)*1000),durationMs:100,sources:{pss:{status:absent?'DENIED':'OK',source:'MOCK'},cpu:{status:absent?'DENIED':'OK',source:'MOCK'}}}}}};
  f.savedRecords=JSON.parse(localStorage.getItem('__monitor_saved_records')||'[]');f.clearCount=0;f.saveCount=0;f.snapshot=()=>({recordSampleCount:f.totalSamples,recordCapacity:120000,recordDurationMs:175250,recordStartedAt:new Date(f.baseTime).toISOString(),sessionId:f.sessionId,status:f.status,device:f.device,packageName:f.packageName,pid:f.sessionId?12345:null,sampleIntervalMs:f.sampleIntervalMs,startedAt:f.sessionId?f.baseTime:null,updatedAt:Date.now(),message:f.status==='WAIT_DEVICE'?'MOCK_WAIT_DEVICE':f.status==='WAIT_APP'?'MOCK_WAIT_APP':'MOCK_MONITOR_STATE',liveSampling:f.sessionId?{streamId:f.sessionId+'-'+f.clearCount,state:['STOPPED','ERROR'].includes(f.status)?'FINISHED':f.status==='STARTING'?'PREPARING':'SAMPLING',sampleIntervalMs:f.sampleIntervalMs,capacity:300,totalSamples:f.totalSamples,evictedSamples:f.evictedSamples,samples:Array.from({length:f.count},(_,i)=>f.sample(f.evictedSamples+i))}:null});
  f.newSession=body=>Object.assign(f,{sessionId:'monitor-session-'+f.startCalls,status:'STARTING',device:body.device,packageName:body.packageName,sampleIntervalMs:body.sampleIntervalMs,count:0,totalSamples:0,evictedSamples:0,missing:false,missingIndices:[],cores:null,axisMissing:false,baseTime:Date.now()});
  window.fetch=async(input,init)=>{
    const url=new URL(typeof input==='string'?input:input.url,location.href),p=url.pathname,m=(init?.method||'GET').toUpperCase();
    f.calls.push({p,m});
    if(/^\/api\/monitor\/[^/]+\/save$/.test(p)&&m==='POST'){
      f.saveCount++;const body=JSON.parse(init.body);let item=f.savedRecords.find(r=>r.saveKey===body.saveKey);
      if(!item){item={id:'record-'+f.saveCount,saveKey:body.saveKey,gameName:body.gameName,note:body.note,device:f.device,packageName:f.packageName,sampleIntervalMs:250,startedAt:new Date(f.baseTime).toISOString(),endedAt:new Date().toISOString(),durationMs:175250,sampleCount:f.totalSamples,savedAt:new Date().toISOString(),samples:Array.from({length:f.totalSamples},(_,i)=>({...f.sample(i),index:i+1}))};f.savedRecords.push(item);localStorage.setItem('__monitor_saved_records',JSON.stringify(f.savedRecords))}
      const {samples,...record}=item;return reply(record);
    }
    if(/^\/api\/monitor\/[^/]+\/clear$/.test(p)&&m==='POST'){f.clearCount++;f.totalSamples=0;f.count=0;f.evictedSamples=0;return reply(f.snapshot())}
    if(p==='/api/monitor/records'&&m==='GET')return reply({records:f.savedRecords.map(({samples,...record})=>record),total:f.savedRecords.length,offset:0,limit:50});
    if(p.startsWith('/api/monitor/records/')){
      const id=decodeURIComponent(p.split('/').at(-1)),item=f.savedRecords.find(r=>r.id===id);
      if(!item)return reply({message:'missing saved record'},404);
      if(m==='DELETE'){f.savedRecords=f.savedRecords.filter(r=>r.id!==id);localStorage.setItem('__monitor_saved_records',JSON.stringify(f.savedRecords));return reply({ok:true})}
      const offset=Number(url.searchParams.get('offset')||0),{samples,...record}=item;return reply({record,offset,liveSampling:{streamId:'saved-'+id+'-'+offset,state:'FINISHED',sampleIntervalMs:250,capacity:300,totalSamples:record.sampleCount,evictedSamples:record.sampleCount-300,samples:samples.slice(offset,offset+300)}})
    }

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
const hoverHasSampleTime = selector => `(()=>{const tooltip=document.querySelector(${JSON.stringify(selector)}),clock=tooltip?.querySelector('[data-testid=monitor-hover-clock]');const elapsed=tooltip?.textContent.match(/第 ([0-9.]+) 秒/);if(!clock||!elapsed)return false;const seconds=Number(elapsed[1]),index=seconds>1?seconds-2:seconds;const date=new Date(window.monitorFixture.baseTime+index*1000);const expected=date.toLocaleDateString('sv-SE')+' '+date.toTimeString().slice(0,8)+'.125';return clock.textContent==='采样时间：'+expected+'（本机时间）'})()`
const page = '[data-testid="monitor-page"]'
const panel = '[data-testid="monitor-live-monitor"]'
const countIs = count => `document.querySelector(${JSON.stringify(panel)})?.getAttribute('data-live-count')==='${count}'`
const field = name => `[data-testid="${name === 'pause' ? 'monitor-live-pause' : 'monitor-' + name}"]`
const clickControl = name => click(field(name))
const fill = async (name, value) => ev(`(()=>{const e=document.querySelector(${JSON.stringify(field(name))});if(!e)throw Error('missing field');const setter=Object.getOwnPropertyDescriptor(e.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype,'value').set;setter.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event(e.tagName==='SELECT'?'change':'input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}))})()`)
try {
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1080, deviceScaleFactor: 1, mobile: false })
  scriptId = (await send('Page.addScriptToEvaluateOnNewDocument', { source: fixture })).identifier
  await send('Page.navigate', { url: APP + '#/monitor' })
  await wait(`!!document.querySelector('[data-testid="monitor-save"]')&&${countIs(300)}`)
  await check('独立监测提供清空、保存本次、已保存记录三个入口', `['monitor-clear','monitor-save','monitor-records'].every(id=>!!document.querySelector('[data-testid="'+id+'"]'))`)
  await check('本次完整记录701点独立于300点显示窗口，并注明容量与丢失边界', `document.querySelector('[data-testid="monitor-record-status"]').textContent.includes('701')&&document.querySelector('[data-testid="monitor-record-status"]').textContent.includes('120,000')&&${countIs(300)}`)
  for (const name of ['cpu','memory','breakdown']) {
    const point = await ev(`(()=>{const e=document.querySelector('[data-testid="monitor-live-${name}-chart"]');e.scrollIntoView({block:'center'});const r=e.querySelector('.recharts-wrapper').getBoundingClientRect();return{x:r.x+r.width*0.55,y:r.y+r.height*0.45}})()`)
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',...point})
    await wait(`(()=>{const e=document.querySelector('[data-testid="monitor-live-${name}-chart"] .recharts-default-tooltip');return e&&e.textContent.includes('第 ')&&e.textContent.includes(' 秒')})()`)
    await check(name+'曲线悬浮显示第几秒和实际数值', `(()=>{const e=document.querySelector('[data-testid="monitor-live-${name}-chart"] .recharts-default-tooltip');return e&&e.textContent.includes('第 ')&&e.querySelectorAll('.recharts-tooltip-item').length>0})()`)
    await check(name+'曲线悬浮显示所选点的本地日期时分秒毫秒', hoverHasSampleTime(`[data-testid="monitor-live-${name}-chart"] .recharts-default-tooltip`))
    const hoverCapture=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(join(OUTPUT,'monitor-hover-'+name+'.png'),Buffer.from(hoverCapture.data,'base64'))
  }
  await clickControl('save')
  await wait(`!!document.querySelector('[data-testid="monitor-save-dialog"]')`)
  await check('保存弹窗居中、游戏名必填、备注可选', `document.querySelector('[data-testid="monitor-save-confirm"]').disabled&&(()=>{const r=document.querySelector('[data-testid="monitor-save-dialog"]').getBoundingClientRect();return Math.abs(r.y+r.height/2-innerHeight/2)<4})()`)
  await fill('game-name','Fixture Saved Game')
  const saveCapture=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(join(OUTPUT,'monitor-save-dialog.png'),Buffer.from(saveCapture.data,'base64'))
  await ev('window.monitorFixture.autoAdvance=true')
  const before = await ev('window.monitorFixture.stateCalls')
  await wait(`window.monitorFixture.stateCalls>=${before}+3`)
  await ev('window.monitorFixture.autoAdvance=false')
  await click('[data-testid="monitor-save-confirm"]')
  await wait(`!document.querySelector('[data-testid="monitor-save-dialog"]')&&window.monitorFixture.savedRecords.length===1`)
  await check('保存时后台持续4Hz轮询且保存超过300点完整记录、自动记录时间和可空备注', `(()=>{const r=window.monitorFixture.savedRecords[0];return r.sampleCount>701&&r.samples.length===r.sampleCount&&r.startedAt&&r.endedAt&&r.durationMs===175250&&r.note===''&&window.monitorFixture.status==='RUNNING'&&window.monitorFixture.stopCalls===0})()`)
  await clickControl('clear')
  await wait(`!!document.querySelector('[data-testid="action-confirmation"]')`)
  await check('清空确认居中并说明继续监测及已保存不受影响', `(()=>{const e=document.querySelector('[data-testid="action-confirmation"]'),r=e.getBoundingClientRect();return Math.abs(r.y+r.height/2-innerHeight/2)<4&&e.textContent.includes('监测会继续')&&e.textContent.includes('已保存')})()`)
  await ev(`[...document.querySelector('[data-testid="action-confirmation"]').querySelectorAll('button')].find(e=>e.textContent==='取消').click()`)
  await check('取消清空没有发送清空请求', 'window.monitorFixture.clearCount===0&&window.monitorFixture.totalSamples>700')
  await clickControl('clear')
  await wait(`!!document.querySelector('[data-testid="action-confirmation"]')`)
  await ev(`[...document.querySelector('[data-testid="action-confirmation"]').querySelectorAll('button')].find(e=>e.textContent==='确认').click()`)
  await wait('window.monitorFixture.clearCount===1&&'+countIs(0))
  await check('清空只归零当前记录，监测继续，已保存记录保留', `window.monitorFixture.totalSamples===0&&window.monitorFixture.status==='RUNNING'&&window.monitorFixture.savedRecords.length===1&&window.monitorFixture.stopCalls===0`)
  await clickControl('records')
  await wait(`document.querySelectorAll('[data-testid="monitor-record-row"]').length===1`)
  await check('记录列表展示游戏名、监测时间、时长、点数和查看入口', `(()=>{const t=document.querySelector('[data-testid="monitor-record-row"]').textContent;return t.includes('Fixture Saved Game')&&t.includes('监测')&&t.includes('2分 55秒')&&t.includes('查看曲线')})()`)
  await click('[data-testid="monitor-record-view"]')
  await wait(`!!document.querySelector('[data-testid="monitor-record-detail"]')`)
  await check('历史完整保存且首片段只绘制300点，提供后续片段入口', `(()=>{const d=document.querySelector('[data-testid="monitor-record-detail"]');return d.textContent.includes('第 1–300 点')&&d.textContent.includes('下一片段')&&d.querySelector('[data-testid="monitor-live-monitor"]').getAttribute('data-live-count')==='300'})()`)
  await ev(`[...document.querySelector('[data-testid="monitor-record-detail"]').querySelectorAll('button')].find(e=>e.textContent.includes('下一片段')).click()`)
  await wait(`document.querySelector('[data-testid="monitor-record-detail"]')?.textContent.includes('第 301–600 点')`)
  await check('历史曲线按片段继续查看全部采样，时间仍取保存点的经过时间', `document.querySelector('[data-testid="monitor-record-detail"] [data-testid="monitor-live-monitor"]').getAttribute('data-live-last-index')==='600'`)
  const historyCapture=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(join(OUTPUT,'monitor-saved-record.png'),Buffer.from(historyCapture.data,'base64'))
  for (const name of ['cpu','memory','breakdown']) {
    const point=await ev(`(()=>{const e=document.querySelector('[data-testid="monitor-record-detail"] [data-testid="monitor-live-${name}-chart"]');e.scrollIntoView({block:'center'});const r=e.querySelector('.recharts-wrapper').getBoundingClientRect();return{x:r.x+r.width*0.55,y:r.y+r.height*0.45}})()`)
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',...point})
    await wait(`(()=>{const e=document.querySelector('[data-testid="monitor-record-detail"] [data-testid="monitor-live-${name}-chart"] .recharts-default-tooltip');return e&&e.textContent.includes('第 ')&&e.textContent.includes(' 秒')})()`)
    await check('历史'+name+'曲线悬浮也显示经过时间',`(()=>{const e=document.querySelector('[data-testid="monitor-record-detail"] [data-testid="monitor-live-${name}-chart"] .recharts-default-tooltip');return e&&e.textContent.includes('第 ')&&e.textContent.includes(' 秒')})()`)
    await check('历史'+name+'曲线悬浮时刻来自保存点且不随页面当前时间变化', hoverHasSampleTime(`[data-testid="monitor-record-detail"] [data-testid="monitor-live-${name}-chart"] .recharts-default-tooltip`))
  }
  await send('Emulation.setDeviceMetricsOverride',{width:420,height:900,deviceScaleFactor:1,mobile:false});await sleep(250)
  await check('窄窗口历史弹窗和三张曲线不横向溢出',`(()=>{const box=document.querySelector('[data-testid="monitor-records-dialog"]');return box&&box.scrollWidth<=box.clientWidth+2&&[...box.querySelectorAll('[data-testid$="-chart"]')].every(e=>{const r=e.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth})})()`)
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1080,deviceScaleFactor:1,mobile:false});await sleep(250)
  const previousDocument = await ev('performance.timeOrigin')
  await send('Page.reload',{ignoreCache:true})
  await wait(`performance.timeOrigin!==${previousDocument}&&!!document.querySelector('[data-testid="monitor-records"]')&&window.monitorFixture.stateCalls>0`)
  await clickControl('records')
  await wait(`document.querySelectorAll('[data-testid="monitor-record-row"]').length===1`)
  await check('重新打开页面后可重新查询先前已保存记录', `document.querySelector('[data-testid="monitor-record-row"]').textContent.includes('Fixture Saved Game')&&window.monitorFixture.savedRecords[0].sampleCount>701`)
  await click('[aria-label="删除Fixture Saved Game的监测记录"]')
  await wait(`!!document.querySelector('[data-testid="action-confirmation"]')`)
  await ev(`[...document.querySelector('[data-testid="action-confirmation"]').querySelectorAll('button')].find(e=>e.textContent==='确认').click()`)
  await wait(`document.querySelector('[data-testid="monitor-record-list"]')?.textContent.includes('还没有保存记录')`)
  await check('删除历史记录需要确认并更新记录列表，不改变当前监测', `window.monitorFixture.savedRecords.length===0&&window.monitorFixture.status==='RUNNING'`)
  await check('没有未处理API、外网漏出或未捕获页面异常', `window.monitorFixture.unexpected.length===0`)
  await check('网络隔离完整',blocked.length===0)
  await check('页面无未捕获异常',exceptions.length===0)
} catch (error) {
  checks.push({name:'专项完整执行',passed:false})
  console.error(error.stack||error)
} finally {
  try {fixtureState=await ev('(()=>{const f=window.monitorFixture;return {calls:f.calls,writes:f.writes,unexpected:f.unexpected,stateCalls:f.stateCalls,saveCount:f.saveCount,clearCount:f.clearCount}})()')}catch{}
  try {if(scriptId)await send('Page.removeScriptToEvaluateOnNewDocument',{identifier:scriptId})}catch{}
  try {await send('Fetch.disable')}catch{}
  ws.close();await fetch(CDP+'/json/close/'+target.id).catch(()=>{})
}
const failed=checks.filter(item=>!item.passed).length
const summary={total:checks.length,passed:checks.length-failed,failed,checks,exceptions,blocked,fixtureState,trueDeviceChecks:0,apiMode:'monitor-records-browser-fixture'}
await writeFile(join(OUTPUT,'monitor-records-ui-summary.json'),JSON.stringify(summary,null,2))
console.log(`实时监测保存记录 UI：${summary.passed}/${summary.total}，失败 ${failed}`)
process.exitCode=failed?1:0
