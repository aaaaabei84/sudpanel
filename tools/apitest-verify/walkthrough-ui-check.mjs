import { requiredUiUrl } from './isolated-ui.mjs'
// Unified manual walkthrough: real isolated browser, synthetic API only; no phone or production database.
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
const APP = requiredUiUrl('SP_APP_URL'), CDP = requiredUiUrl('SP_CDP'), OUT = process.env.SP_OUTPUT_DIR
for (const raw of [APP, CDP]) {
  const url = new URL(raw)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || ['18790', '9222', '9223'].includes(url.port)) throw Error('必须使用隔离本机端口')
}
await mkdir(OUT, { recursive: true })
const target = await (await fetch(CDP + '/json/new?about:blank', { method: 'PUT' })).json()
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
let sequence = 0, scriptId
const pending = new Map(), checks = [], blocked = [], errors = []
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error('CDP deadline ' + method)) }, 15000)
  pending.set(id, message => { clearTimeout(timer); message.error ? reject(Error(JSON.stringify(message.error))) : resolve(message.result) })
  ws.send(JSON.stringify({ id, method, params }))
})
ws.addEventListener('message', event => {
  const message = JSON.parse(event.data)
  if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text)
  if (message.method === 'Fetch.requestPaused') {
    const { requestId, request } = message.params, url = new URL(request.url)
    const safe = url.origin === new URL(APP).origin && !url.pathname.startsWith('/api/')
    if (!safe) blocked.push(url.origin + url.pathname)
    void send(safe ? 'Fetch.continueRequest' : 'Fetch.failRequest', safe ? { requestId } : { requestId, errorReason: 'BlockedByClient' })
  }
  pending.get(message.id)?.(message); pending.delete(message.id)
})
const ev = async expression => {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails))
  return result.result.value
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const wait = async expression => {
  const end = Date.now() + 15000
  while (Date.now() < end) { if (await ev(`Boolean(${expression})`)) return; await sleep(50) }
  throw Error('UI deadline ' + expression + '\n' + await ev('document.body.innerText.slice(-3000)'))
}
const test = name => `document.querySelector('[data-testid="${name}"]')`
const click = name => ev(`${test(name)}.click()`)
const button = text => `[...document.querySelectorAll('button')].find(button=>button.textContent.trim()===${JSON.stringify(text)})`
const check = async (name, expression) => {
  const passed = !!await ev(expression); checks.push({ name, passed }); console.log((passed ? 'PASS ' : 'FAIL ') + name)
}
const fixture = String.raw`(()=>{
 const f=window.walkFixture={run:JSON.parse(sessionStorage.getItem('walkFixtureRun')||'null'),starts:[],actions:[],configs:[],configWrites:[],reads:0,holdAction:false,holdRead:false,releases:[],unexpected:[]};
 f.points=[{id:1,direction:'APPTOMG',group:'apptomg',seq:1,stateName:'fixture_app',description:'fixture APP 状态'},
 {id:2,direction:'MGTOAPP',group:'mgtoapp_game',seq:2,stateName:'fixture_game',description:'fixture 游戏状态'}].map(p=>({...p,resourceKey:p.stateName,dataSchema:'isIn=true',keyword:p.stateName,prompt:'fixture 操作说明',triggerType:'AUTO',judgeMode:'AUTO',autoPass:true,enabled:true,tapCount:1}));
 const copy=x=>JSON.parse(JSON.stringify(x)), reply=(x,status=200)=>new Response(JSON.stringify(x),{status,headers:{'Content-Type':'application/json'}}),gate=()=>new Promise(resolve=>f.releases.push(resolve));
 f.snapshot=()=>copy(f.run);
 window.fetch=async(input,init)=>{
  const u=new URL(typeof input==='string'?input:input.url,location.href),p=u.pathname,m=init?.method||'GET',body=init?.body?JSON.parse(init.body):null;
  if(u.origin!==location.origin){f.unexpected.push({p,m});throw Error('external blocked')}
  if(p==='/api/meta')return reply({name:'SudPanel',version:'fixture'});
  if(p==='/api/devices')return reply([{serial:'fixture-device',status:'device',model:'Fixture'}]);
  if(p==='/api/appearance')return reply({revision:0,configured:false,settings:{schemaVersion:1,mode:'dark',backgroundA:'#93c5fd',backgroundB:'#f9a8d4',accent:'#2563eb',surfaceOpacity:45,blur:20,radius:24,shadow:45,reducedEffects:false,fontWeight:450,fontScale:100},background:null});
  if(p==='/api/points'||p==='/api/walkthrough/points')return reply(f.points.filter(point=>!u.searchParams.get('direction')||point.direction===u.searchParams.get('direction')));
  if(p==='/api/walkthrough/configs'){
   if(m==='POST'){f.configWrites.push({m,...body});f.configs.push({...body,id:81,updatedAt:new Date().toISOString()});return reply(f.configs.at(-1))}
   return reply(f.configs);
  }
  if(p==='/api/walkthrough/configs/81'){
   f.configWrites.push({m,...body});
   if(m==='DELETE'){f.configs=[];return new Response(null,{status:204})}
   f.configs=[{...body,id:81,updatedAt:new Date().toISOString()}];return reply(f.configs[0]);
  }
  if(p==='/api/walkthrough/runs'&&m==='GET')return reply(f.run?[f.snapshot()]:[]);
  if(p==='/api/walkthrough/runs'&&m==='POST'){
   f.starts.push(body);const points=body.pointIds.map(id=>f.points.find(point=>point.id===id));
   f.run={...body,id:71,runId:71,status:'RUNNING',revision:0,index:0,done:0,total:points.length,current:points[0],points,pendingLog:null,captureStartedAt:new Date().toISOString(),captureEndedAt:null,attempts:[],results:[],startTime:new Date().toISOString(),endTime:null};sessionStorage.setItem('walkFixtureRun',JSON.stringify(f.run));return reply(f.snapshot());
  }
  if(p==='/api/walkthrough/runs/71'&&m==='GET'){
   f.reads++;const snapshot=f.snapshot();if(f.holdRead){f.holdRead=false;await gate()}return reply(snapshot);
  }
  const action=p.match(new RegExp('^/api/walkthrough/runs/71/(capture|judge|skip|pause|resume|stop)$'));
  if(action&&m==='POST'){
   const kind=action[1];f.actions.push({kind,...body});if(f.holdAction){f.holdAction=false;await gate()}
   if(body.expectedRevision!==f.run.revision||body.expectedPointId!==f.run.current?.id)return reply({message:'FIXTURE_STALE_POINT'},409);
   f.run.revision++;
   if(kind==='capture'){
    f.run.pendingLog='10-25 10:00:01.001 I Fixture: '+f.run.current.stateName+' {"isIn":true}';
    f.run.captureEndedAt=new Date().toISOString();f.run.attempts.push({id:f.run.attempts.length+1,pointId:f.run.current.id,ordinal:f.run.attempts.length+1,startedAt:f.run.captureStartedAt,endedAt:f.run.captureEndedAt,log:f.run.pendingLog,hitCount:1,warning:null});
   }else if(kind==='judge'||kind==='skip'){
    f.run.results.push({pointId:f.run.current.id,result:kind==='skip'?'SKIP':body.result,note:body.note||'',log:f.run.pendingLog||'',point:f.run.current,createdAt:new Date().toISOString(),attemptId:f.run.attempts.at(-1)?.id||null});
    f.run.done++;f.run.index++;f.run.current=f.run.points[f.run.index]||null;f.run.pendingLog=null;
    if(!f.run.current){f.run.status='COMPLETED';f.run.endTime=new Date().toISOString()}
   }else if(kind==='pause')f.run.status='PAUSED';else if(kind==='resume'){f.run.status='RUNNING';f.run.pendingLog=null}else {f.run.status='STOPPED';f.run.endTime=new Date().toISOString()}
   sessionStorage.setItem('walkFixtureRun',JSON.stringify(f.run));
   return reply(f.snapshot());
  }
  if(m==='GET'&&(p==='/api/configs'||p==='/api/walkthrough/configs'))return reply([]);
  if(m==='GET'&&(p==='/api/runs'||p==='/api/perf/runs'||p==='/api/perf/runs/active'||p.startsWith('/api/apitest/')))return reply([]);
  if(m==='GET'&&p==='/api/perf/runs/page')return reply({items:[],hasMore:false});
  f.unexpected.push({p,m});return reply({message:'FIXTURE_BLOCKED'},409);
 };
})()`
try {
  await send('Page.enable'); await send('Runtime.enable')
  await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
  scriptId = (await send('Page.addScriptToEvaluateOnNewDocument', { source: fixture })).identifier
  await send('Page.navigate', { url: APP + '#/verify' })
  await wait(`${test('walk-point-1')}&&${test('walk-point-2')}&&${test('walk-start')}`)
  await check('统一走查入口同时展示两个方向测试点', "document.body.innerText.includes('APP')&&document.body.innerText.includes('MG')")
  await ev(`for(const id of [1,2]){const root=document.querySelector('[data-testid="walk-point-'+id+'"]');const box=root.matches('[role=checkbox],input[type=checkbox]')?root:root.querySelector('[role=checkbox],input[type=checkbox]');if(box&&!(box.checked||box.getAttribute('aria-checked')==='true'))box.click()}`)
  await ev(`(()=>{const input=${test('walk-game-name')};Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'fixture game');input.dispatchEvent(new Event('input',{bubbles:true}))})()`)
  await ev(`document.querySelector('button[aria-label="上移 fixture 游戏状态"]').click()`)
  await wait(`${test('walk-config-select')}`)
  await ev(`(()=>{const input=document.querySelector('input[aria-label="配置名称"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'fixture mixed plan');input.dispatchEvent(new Event('input',{bubbles:true}))})()`)
  await ev(`${button('另存新配置')}.click()`); await wait('window.walkFixture.configs.length===1')
  await check('混合配置保存执行顺序和本轮信息且不启动走查', "window.walkFixture.configs[0].pointIds.join(',')==='2,1'&&window.walkFixture.configs[0].gameName==='fixture game'&&window.walkFixture.starts.length===0")
  await ev(`${button('清空')}.click();(()=>{const select=${test('walk-config-select')};Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(select,'new-81');select.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await sleep(80); await ev(`${button('加载配置')}.click()`)
  await wait(`!${test('walk-start')}.disabled`)
  await check('加载配置恢复两方向选点并保留顺序', `[...document.querySelectorAll('[data-testid^="walk-point-"] [role="checkbox"]')].filter(box=>box.getAttribute('aria-checked')==='true').length===2&&${test('walk-game-name')}.value==='fixture game'`)
  await ev(`(()=>{const input=document.querySelector('input[aria-label="配置名称"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'fixture renamed plan');input.dispatchEvent(new Event('input',{bubbles:true}))})()`)
  await ev(`${button('覆盖选中配置')}.click()`); await wait("window.walkFixture.configWrites.some(item=>item.m==='PUT')")
  await check('覆盖配置沿用同一配置身份且不新增运行', "window.walkFixture.configs.length===1&&window.walkFixture.configs[0].id===81&&window.walkFixture.configs[0].name==='fixture renamed plan'&&window.walkFixture.starts.length===0")
  await ev(`${button('删除配置')}.click()`); await wait("document.querySelector('[data-testid=action-confirmation]')")
  await ev(`[...document.querySelectorAll('[data-testid=action-confirmation] button')].find(button=>button.textContent.trim()==='确认').click()`)
  await wait('window.walkFixture.configs.length===0')
  await check('删除配置保留当前选点、游戏信息且没有启动测试', `window.walkFixture.starts.length===0&&!${test('walk-start')}.disabled&&${test('walk-game-name')}.value==='fixture game'`)
  await wait(`${test('walk-start')}&&!${test('walk-start')}.disabled`)
  await click('walk-start'); await wait(`${test('walk-current')}&&window.walkFixture.run`)
  await check('单次运行包含两个方向且执行调整后的顺序', "window.walkFixture.starts.length===1&&window.walkFixture.starts[0].pointIds.join(',')==='2,1'&&window.walkFixture.run.points.length===2&&window.walkFixture.run.points[0].direction!==window.walkFixture.run.points[1].direction")
  const initialPoint = await ev('window.walkFixture.run.current.id')
  await ev(`window.walkFixture.holdAction=true;${test('walk-capture')}.click();${test('walk-capture')}.click()`)
  await wait('window.walkFixture.actions.length===1&&window.walkFixture.releases.length===1')
  await check('同帧双击采集只发一次POST并锁住推进操作', `window.walkFixture.actions.length===1&&${test('walk-capture')}.disabled&&${test('walk-skip')}.disabled`)
  await check('采集携带当前测试点与修订号', `window.walkFixture.actions[0].expectedPointId===${initialPoint}&&window.walkFixture.actions[0].expectedRevision===0`)
  await ev('window.walkFixture.releases.shift()()')
  await wait(`${test('walk-pass')}&&!${test('walk-pass')}.disabled&&window.walkFixture.run.revision===1`)
  await check('采集仅形成证据，不推进测试点或完成进度', `window.walkFixture.run.current.id===${initialPoint}&&window.walkFixture.run.done===0&&${test('walk-current')}.textContent.includes('fixture_')`)
  await check('采集证据可见且首项未被标为完成', `document.body.innerText.includes('isIn')&&window.walkFixture.run.results.length===0`)
  await check('字段值辅助核对展示布尔值匹配而非自动判定', `document.body.innerText.includes('值相符')&&window.walkFixture.run.done===0`)
  await ev("location.hash='#/dashboard'"); await sleep(120)
  await ev("location.hash='#/verify'")
  await wait(`${test('walk-current')}&&${test('walk-pass')}&&!${test('walk-pass')}.disabled`)
  await check('切换页面后当前项、日志和修订保持', `window.walkFixture.run.current.id===${initialPoint}&&document.body.innerText.includes('isIn')&&window.walkFixture.starts.length===1`)
  await ev('window.walkFixture.holdRead=true')
  await wait('window.walkFixture.releases.length===1')
  await click('walk-pass')
  await wait('window.walkFixture.run.done===1')
  await check('判定绑定采集后的新修订且只推进一项', `window.walkFixture.actions.at(-1).expectedRevision===1&&window.walkFixture.actions.at(-1).expectedPointId===${initialPoint}&&window.walkFixture.run.results.length===1`)
  await ev('window.walkFixture.releases.shift()()'); await sleep(250)
  const nextPoint = await ev('window.walkFixture.run.current.id')
  await check('迟到GET不会复活旧测试点与旧证据', `${test('walk-current')}.textContent.includes(window.walkFixture.run.current.stateName)&&window.walkFixture.run.current.id===${nextPoint}&&window.walkFixture.run.pendingLog===null`)
  await check('最后一项尚未判定时完成进度不是100%', `window.walkFixture.run.done===1&&window.walkFixture.run.total===2&&(!${test('walk-progress')}||!${test('walk-progress')}.textContent.includes('100%'))`)
  const beforeReload = await ev('performance.timeOrigin')
  await send('Page.reload')
  await wait(`performance.timeOrigin!==${beforeReload}&&${test('walk-current')}&&window.walkFixture?.run?.done===1`)
  await check('刷新后从服务端恢复未完成轮次和已判定结果', `window.walkFixture.run.id===71&&window.walkFixture.run.current.id===${nextPoint}&&window.walkFixture.run.results.length===1&&${test('walk-current')}.textContent.includes(window.walkFixture.run.current.stateName)`)
  await click('walk-pause'); await wait("window.walkFixture.run.status==='PAUSED'")
  await check('暂停保留当前项与已判定结果并禁采集', `${test('walk-capture')}.disabled&&window.walkFixture.run.done===1&&window.walkFixture.run.current.id===${nextPoint}`)
  await click('walk-resume'); await wait("window.walkFixture.run.status==='RUNNING'")
  await check('显式恢复后仍停留本项且不自动判定', `window.walkFixture.run.done===1&&window.walkFixture.run.current.id===${nextPoint}&&${test('walk-pass')}.disabled`)
  await ev(`(()=>{const input=document.querySelector('textarea[aria-label="本项判定备注"]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'fixture 不适用原因');input.dispatchEvent(new Event('input',{bubbles:true}))})()`)
  await sleep(60)
  await ev(`window.walkFixture.holdAction=true;${test('walk-skip')}.click();${test('walk-skip')}.click()`)
  await wait('window.walkFixture.releases.length===1')
  await check('同帧双击跳过只发送一次且不串下一项', "window.walkFixture.actions.filter(action=>action.kind==='skip').length===1&&window.walkFixture.run.done===1")
  await ev('window.walkFixture.releases.shift()()'); await wait("window.walkFixture.run.status==='COMPLETED'")
  await check('完成后保留两个独立结果并无自动PASS', "window.walkFixture.run.results.map(result=>result.result).join(',')==='PASS,SKIP'&&window.walkFixture.run.done===2")
  await click('walk-history'); await wait(`${test('walk-run-71')}`)
  await check('统一历史展示完成轮次并提供独立报告入口', `${test('walk-run-71')}.textContent.includes('fixture game')&&!!${test('walk-run-71')}.querySelector('a[href$="/report"]')&&window.walkFixture.run.results.length===2`)
  await check('没有业务API、真机操作或未捕获浏览器异常', `window.walkFixture.unexpected.length===0&&${blocked.length}===0&&${errors.length}===0`)
} catch (error) {
  checks.push({ name: '统一走查专项无异常', passed: false }); console.error(error.stack)
} finally {
  const fixtureState = await ev('window.walkFixture').catch(() => null)
  const screenshot = await send('Page.captureScreenshot', { format: 'png' }).catch(() => null)
  if (screenshot?.data) await writeFile(join(OUT, 'walkthrough.png'), Buffer.from(screenshot.data, 'base64'))
  await writeFile(join(OUT, 'walkthrough-ui-results.json'), JSON.stringify({ checks, blocked, errors, fixtureState }, null, 2))
  if (scriptId) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }).catch(() => {})
  ws.close(); await fetch(CDP + '/json/close/' + target.id).catch(() => {})
}
console.log(checks.filter(check => check.passed).length + '/' + checks.length + ' walkthrough passed')
if (checks.some(check => !check.passed)) process.exitCode = 1
