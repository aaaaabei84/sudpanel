import { requiredUiUrl } from './isolated-ui.mjs'
// 统一走查防重由 walkthrough-ui-check.mjs 完整接续；本文件保留监测自适应读取回归。
// 全API夹具，静态隔离页，不访问手机或数据库。
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
const APP = requiredUiUrl('SP_APP_URL'), CDP = requiredUiUrl('SP_CDP'), OUT = process.env.SP_OUTPUT_DIR
for (const raw of [APP, CDP]) {
  const u = new URL(raw)
  if (u.hostname !== '127.0.0.1' || ['18790', '9222', '9223'].includes(u.port)) throw Error('必须使用隔离端口')
}
await mkdir(OUT, { recursive: true })
if (!process.env.SP_STABILITY_MONITOR_ONLY) await import('./walkthrough-ui-check.mjs')
const target = await (await fetch(CDP + '/json/new?about:blank', { method: 'PUT' })).json()
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
let next = 0, scriptId
const pending = new Map(), checks = [], blocked = [], errors = []
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++next, timer = setTimeout(() => { pending.delete(id); reject(Error('CDP deadline ' + method)) }, 15000)
  pending.set(id, message => { clearTimeout(timer); message.error ? reject(Error(JSON.stringify(message.error))) : resolve(message.result) })
  ws.send(JSON.stringify({ id, method, params }))
})
ws.addEventListener('message', event => {
  const m = JSON.parse(event.data)
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text)
  if (m.method === 'Fetch.requestPaused') {
    const { requestId, request } = m.params, u = new URL(request.url)
    const safe = u.origin === new URL(APP).origin && !u.pathname.startsWith('/api/')
    if (!safe) blocked.push(u.origin + u.pathname)
    void send(safe ? 'Fetch.continueRequest' : 'Fetch.failRequest', safe ? { requestId } : { requestId, errorReason: 'BlockedByClient' })
  }
  pending.get(m.id)?.(m); pending.delete(m.id)
})
const ev = async expression => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails))
  return r.result.value
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const wait = async expression => {
  const end = Date.now() + 12000
  while (Date.now() < end) { if (await ev(`Boolean(${expression})`)) return; await sleep(50) }
  throw Error('UI deadline ' + expression + '\n' + await ev('document.body.innerText.slice(-2000)'))
}
const button = text => `[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)})`
const click = async text => { await ev(`${button(text)}.click()`); await sleep(80) }
const check = async (name, expression) => {
  const passed = !!await ev(expression); checks.push({ name, passed }); console.log((passed ? 'PASS ' : 'FAIL ') + name)
}
const fixture = String.raw`(()=>{
 const f=window.stabilityFixture={walk:{revision:0,done:0,status:'RUNNING',pendingLog:null},actions:[],reads:0,monitorReads:0,monitorStatus:'IDLE',holdAction:false,holdRead:false,releases:[],unexpected:[],hidden:false};
 Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>f.hidden?'hidden':'visible'});
 f.points=[1,2,3].map(id=>({id,direction:'MGTOAPP',group:'mgtoapp_game',seq:id,stateName:'fixture-state-'+id,resourceKey:'fixture-'+id,description:'测试点'+id,dataSchema:'{}',keyword:'fixture-state',prompt:'',triggerType:'MANUAL',judgeMode:'MANUAL',autoPass:false,enabled:true,tapCount:1}));
 f.current=()=>({runId:61,direction:'MGTOAPP',total:3,...f.walk,current:f.walk.status==='RUNNING'?f.points[f.walk.done]:null});
 const reply=(x,status=200)=>new Response(JSON.stringify(x),{status,headers:{'Content-Type':'application/json'}});
 const gate=()=>new Promise(resolve=>f.releases.push(resolve));
 window.fetch=async(input,init)=>{
  const u=new URL(typeof input==='string'?input:input.url,location.href),p=u.pathname,m=init?.method||'GET';
  if(u.origin!==location.origin){f.unexpected.push(p);throw Error('external blocked')}
  if(p==='/api/meta')return reply({version:'fixture',name:'SudPanel'});
  if(p==='/api/devices')return reply([{serial:'fixture-device',status:'device',model:'Fixture'}]);
  if(p==='/api/appearance')return reply({revision:0,configured:false,settings:{schemaVersion:1,mode:'dark',backgroundA:'#93c5fd',backgroundB:'#f9a8d4',accent:'#2563eb',surfaceOpacity:45,blur:20,radius:24,shadow:45,reducedEffects:false},background:null});
  if(p==='/api/points')return reply(f.points);
  if(p==='/api/configs'||p==='/api/runs'&&m==='GET')return reply([]);
  if(p==='/api/runs'&&m==='POST')return reply({runId:61,mode:'manual',total:3});
  if(p==='/api/runs/61/current') { f.reads++;const result=f.current();if(f.holdRead){f.holdRead=false;await gate()}return reply(result); }
  const action=p.match(/^\/api\/runs\/61\/current\/(trigger|skip|judge)$/);
  if(action&&m==='POST') {
   const body=JSON.parse(init.body||'{}');f.actions.push({kind:action[1],...body});
   if(f.holdAction){f.holdAction=false;await gate()}
   if(body.expectedPointId!==f.walk.done+1||body.expectedRevision!==f.walk.revision)return reply({message:'FIXTURE_STALE_POINT'},409);
   f.walk.revision++;
   if(action[1]==='trigger')f.walk.pendingLog='fixture-state captured log';
   else {f.walk.done++;f.walk.pendingLog=null;if(f.walk.done===3)f.walk.status='COMPLETED'}
   return reply({autoJudged:false,matched:'fixture-state captured log',revision:f.walk.revision});
  }
  if(p==='/api/runs/61')return reply({runId:61,direction:'MGTOAPP',status:f.walk.status,total:3,results:[]});
  if(p==='/api/monitor') {f.monitorReads++;return reply({sessionId:f.monitorStatus==='IDLE'?null:'fixture-monitor',status:f.monitorStatus,device:'fixture-device',packageName:'com.example.fixture',sampleIntervalMs:250,pid:null,startedAt:Date.now(),updatedAt:Date.now(),message:'fixture',liveSampling:null});}
  if(p==='/api/monitor/options')return reply({defaultPackage:'com.example.fixture',packages:['com.example.fixture']});
  // 首页只读卡片、性能配置读取不参与本专项，给明确空列表；所有未声明写入一律拒绝。
  if(m==='GET'&&(/^\/api\/perf\//.test(p)||/^\/api\/apitest\/(batches|history)/.test(p)))return reply(p.endsWith('/page')?{items:[],nextCursor:null}:[]);
  f.unexpected.push({p,m});return reply({message:'FIXTURE_BLOCKED'},409);
 };
})()`
try {
  await send('Page.enable'); await send('Runtime.enable'); await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
  scriptId = (await send('Page.addScriptToEvaluateOnNewDocument', { source: fixture })).identifier
  await send('Page.navigate', { url: APP + '#/monitor' })
  await ev("location.hash='#/monitor'"); await wait('!!document.querySelector(\'[data-testid="monitor-page"]\')&&window.stabilityFixture.monitorReads>0')
  const idle = await ev('window.stabilityFixture.monitorReads'); await sleep(1250)
  await check('空闲监测不再每秒读取四次', `window.stabilityFixture.monitorReads-${idle}<=1`)
  await ev("location.hash='#/dashboard'"); await sleep(100)
  const inactive = await ev('window.stabilityFixture.monitorReads'); await sleep(1250)
  await check('离开监测页面降低轮询', `window.stabilityFixture.monitorReads-${inactive}<=1`)
  await ev("window.stabilityFixture.monitorStatus='RUNNING';location.hash='#/monitor'")
  await wait("document.querySelector('[data-testid=monitor-state]').textContent==='监测中'")
  const foreground = await ev('window.stabilityFixture.monitorReads'); await sleep(1250)
  await check('前台活动监测仍每秒读取四次', `window.stabilityFixture.monitorReads-${foreground}>=4&&window.stabilityFixture.monitorReads-${foreground}<=6`)
  await ev("window.stabilityFixture.hidden=true;document.dispatchEvent(new Event('visibilitychange'))"); await sleep(80)
  const hidden = await ev('window.stabilityFixture.monitorReads'); await sleep(1250)
  await check('浏览器标签隐藏时降低轮询', `window.stabilityFixture.monitorReads-${hidden}<=1`)
  await ev("window.stabilityFixture.hidden=false;document.dispatchEvent(new Event('visibilitychange'))"); await sleep(150)
  await check('重新可见立即接管且未发送停止或重启', `window.stabilityFixture.monitorReads>${hidden}&&window.stabilityFixture.monitorStatus==='RUNNING'&&window.stabilityFixture.unexpected.every(x=>x.m==='GET')`)
  await check('无API漏网或浏览器异常', `${blocked.length}===0&&${errors.length}===0`)
} finally {
  const fixtureState = await ev('window.stabilityFixture').catch(() => null)
  await writeFile(join(OUT, 'functional-stability-results.json'), JSON.stringify({ checks, blocked, errors, fixtureState }, null, 2))
  if (scriptId) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }).catch(() => {})
  ws.close(); await fetch(CDP + '/json/close/' + target.id).catch(() => {})
}
console.log(checks.filter(c => c.passed).length + '/' + checks.length + ' passed')
if (checks.some(c => !c.passed)) process.exitCode = 1
