import { requiredUiUrl } from './isolated-ui.mjs'
// Real wheel/layout and management regression using synthetic points on an isolated static origin.
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
const APP = requiredUiUrl('SP_APP_URL'), CDP = requiredUiUrl('SP_CDP'), OUT = process.env.SP_OUTPUT_DIR
for (const raw of [APP, CDP]) {
  const url = new URL(raw)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || ['18790', '9222', '9223'].includes(url.port)) throw Error('必须使用独立本机端口')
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
  if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text)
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
  const until = Date.now() + 15000
  while (Date.now() < until) { if (await ev(`Boolean(${expression})`)) return; await sleep(50) }
  throw Error('UI deadline ' + expression + '\n' + await ev('document.body.innerText.slice(-2500)'))
}
const test = name => `document.querySelector('[data-testid="${name}"]')`
const dialog = test('walk-points-dialog'), scroll = test('walk-points-scroll')
const button = (text, within = dialog) => `[...${within}.querySelectorAll('button')].find(button=>button.textContent.trim()===${JSON.stringify(text)})`
const check = async (name, expression) => {
  const passed = !!await ev(expression); checks.push({ name, passed }); console.log((passed ? 'PASS ' : 'FAIL ') + name)
}
const edit = async (selector, value, textarea = false) => {
  await ev(`(()=>{const input=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(${textarea ? 'HTMLTextAreaElement' : 'HTMLInputElement'}.prototype,'value').set.call(input,${JSON.stringify(value)});input.dispatchEvent(new Event('input',{bubbles:true}))})()`)
  await sleep(35)
}
const choose = async (selector, value) => {
  await ev(`(()=>{const input=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(input,${JSON.stringify(value)});input.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await sleep(50)
}
const wheel = async (deltaY, deltaX = 0) => {
  const point = await ev(`(()=>{const r=${scroll}.getBoundingClientRect();return {x:Math.min(innerWidth-8,r.left+35),y:r.top+Math.min(r.height-12,65)}})()`)
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaY, deltaX })
  await sleep(100)
}
const edges = () => ev(`(()=>{const a=${test('walk-points-header')}.getBoundingClientRect(),b=${test('walk-points-footer')}.getBoundingClientRect();return {headerTop:a.top,headerBottom:a.bottom,footerTop:b.top,footerBottom:b.bottom}})()`)
const fixture = String.raw`(()=>{
 const f=window.pointsFixture={writes:[],unexpected:[],holdWrite:false,releases:[],nextId:1001};
 f.points=Array.from({length:36},(_,index)=>{const id=index+1,suffix=String(id).padStart(2,'0'),stateName='fixture_state_'+suffix;return {id,direction:id%2?'APPTOMG':'MGTOAPP',group:id%2?'apptomg':'mgtoapp_game',seq:id,stateName,resourceKey:'fixture_'+id,description:'fixture point'+suffix,dataSchema:'isIn=true',keyword:id===9?' '+stateName+' ':id%3===1?stateName:id%3===2?'':'fixture_keyword_'+suffix,prompt:'fixture 操作说明 '+suffix,triggerType:'MANUAL',judgeMode:'MANUAL',autoPass:false,enabled:id!==36,tapCount:1}});
 const copy=x=>JSON.parse(JSON.stringify(x)),reply=(x,status=200)=>new Response(JSON.stringify(x),{status,headers:{'Content-Type':'application/json'}});
 window.fetch=async(input,init)=>{
  const u=new URL(typeof input==='string'?input:input.url,location.href),p=u.pathname,m=init?.method||'GET',body=init?.body?JSON.parse(init.body):null;
  if(u.origin!==location.origin){f.unexpected.push({p,m});throw Error('external blocked')}
  if(p==='/api/meta')return reply({name:'SudPanel',version:'fixture'});
  if(p==='/api/devices')return reply([]);
  if(p==='/api/appearance')return reply({revision:0,configured:false,settings:{schemaVersion:1,mode:'dark',backgroundA:'#93c5fd',backgroundB:'#f9a8d4',accent:'#2563eb',surfaceOpacity:45,blur:20,radius:24,shadow:45,reducedEffects:true},background:null});
  if(p==='/api/walkthrough/points'&&m==='GET')return reply(copy(u.searchParams.get('all')==='true'?f.points:f.points.filter(point=>point.enabled)));
  const pointId=p.startsWith('/api/walkthrough/points/')?Number(p.split('/').at(-1)):null;
  if((p==='/api/walkthrough/points'&&m==='POST')||(pointId&&['PUT','DELETE'].includes(m))){
   f.writes.push({p,m,body});if(f.holdWrite){f.holdWrite=false;await new Promise(resolve=>f.releases.push(resolve))}
   if(m==='POST'){const point={...body,id:f.nextId++,keyword:body.keyword?.trim()||body.stateName.trim()};f.points.push(point);return reply(point)}
   if(m==='PUT'){const point={...body,id:pointId,keyword:body.keyword?.trim()||body.stateName.trim()};f.points=f.points.map(old=>old.id===pointId?point:old);return reply(point)}
   f.points=f.points.filter(point=>point.id!==pointId);return new Response(null,{status:204});
  }
  if(m==='GET'&&['/api/walkthrough/runs','/api/walkthrough/configs','/api/configs','/api/runs','/api/perf/runs','/api/perf/runs/active'].includes(p))return reply([]);
  f.unexpected.push({p,m});return reply({message:'FIXTURE_BLOCKED'},409);
 };
})()`
try {
  await send('Page.enable'); await send('Runtime.enable')
  await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 800, deviceScaleFactor: 1, mobile: false })
  scriptId = (await send('Page.addScriptToEvaluateOnNewDocument', { source: fixture })).identifier
  await send('Page.navigate', { url: APP + '#/verify' })
  await wait("[...document.querySelectorAll('button')].some(button=>button.textContent.trim()==='测试点管理')")
  await ev("[...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='测试点管理').click()")
  await wait(`${dialog}&&${scroll}&&${dialog}.querySelectorAll('tbody tr').length===36`)
  await check('管理列表包含36条两方向及停用测试点', `${dialog}.querySelectorAll('tbody tr').length===36&&!!${test('walk-manage-point-36')}`)
  await check('旧关键字仅边界空格不同也自动展开且加载不改原值', `${test('walk-manage-point-9')}.querySelector('[role="checkbox"][aria-label="自定义日志关键字"]')?.getAttribute('aria-checked')==='true'&&${test('walk-manage-point-9')}.querySelector('input[aria-label="自定义日志关键字内容"]')?.value===' fixture_state_09 '&&window.pointsFixture.writes.length===0`)
  const dimensions = [[1440, 800], [1024, 640], [420, 800], [1440, 430]]
  for (const [width, height] of dimensions) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await sleep(120)
    await ev(`${scroll}.scrollTop=0;${scroll}.scrollLeft=0`)
    const before = await edges()
    await check(`${width}×${height} 弹窗和固定操作区完整位于视口`, `(()=>{const d=${dialog}.getBoundingClientRect(),h=${test('walk-points-header')}.getBoundingClientRect(),f=${test('walk-points-footer')}.getBoundingClientRect();return d.left>=-1&&d.right<=innerWidth+1&&d.top>=-1&&d.bottom<=innerHeight+1&&h.top>=0&&f.bottom<=innerHeight&&${scroll}.clientHeight>=35})()`)
    await check(`${width}×${height} 内容区具有真实纵向溢出`, `${scroll}.scrollHeight>${scroll}.clientHeight+200`)
    await wheel(600)
    await check(`${width}×${height} 实际鼠标滚轮能向下滚动`, `${scroll}.scrollTop>0`)
    for (let attempt = 0; attempt < 12; attempt++) {
      if (await ev(`${scroll}.scrollTop>=${scroll}.scrollHeight-${scroll}.clientHeight-2`)) break
      await wheel(1200)
    }
    await check(`${width}×${height} 实际滚轮能到末项并看到第36行`, `(()=>{const s=${scroll},a=s.getBoundingClientRect(),r=${test('walk-manage-point-36')}.getBoundingClientRect();return s.scrollTop>=s.scrollHeight-s.clientHeight-2&&r.bottom<=a.bottom+2&&r.bottom>a.top&&r.top<a.bottom})()`)
    const after = await edges()
    await check(`${width}×${height} 纵向滚动时标题和关闭操作区位置固定`, `${Math.abs(before.headerTop-after.headerTop)}<1.5&&${Math.abs(before.headerBottom-after.headerBottom)}<1.5&&${Math.abs(before.footerTop-after.footerTop)}<1.5&&${Math.abs(before.footerBottom-after.footerBottom)}<1.5`)
    const bottom = await ev(`${scroll}.scrollTop`)
    await wheel(-600)
    await check(`${width}×${height} 实际鼠标滚轮能向上回滚`, `${scroll}.scrollTop<${bottom}`)
    await check(`${width}×${height} 默认单框和自定义展开框不跨列，展开框竖排`, `(()=>{const inputs=[...${dialog}.querySelectorAll('tbody tr input[aria-label="state"]')];return inputs.every(first=>{const td=first.closest('td'),a=first.getBoundingClientRect(),second=td.querySelector('input[aria-label="自定义日志关键字内容"]'),b=second?.getBoundingClientRect(),cell=td.getBoundingClientRect(),next=td.nextElementSibling.getBoundingClientRect();return (!b||a.bottom<=b.top+1)&&a.left>=cell.left-1&&a.right<=cell.right+1&&a.right<=next.left+1&&(!b||(b.left>=cell.left-1&&b.right<=cell.right+1&&b.right<=next.left+1))})})()`)
    if (await ev(`${scroll}.scrollWidth>${scroll}.clientWidth+2`)) {
      for (let attempt = 0; attempt < 4; attempt++) await wheel(0, 1600)
      await check(`${width}×${height} 实际横向滚轮可到保存删除操作列`, `(()=>{const s=${scroll},a=s.getBoundingClientRect(),r=${dialog}.querySelector('tbody tr:last-child td:last-child').getBoundingClientRect();return s.scrollLeft>0&&r.right<=a.right+2&&r.right>a.left})()`)
    } else await check(`${width}×${height} 宽屏全部操作列无需横向滚动即可展示`, `${scroll}.querySelector('table').getBoundingClientRect().right<=${scroll}.getBoundingClientRect().right+2`)
  }
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 800, deviceScaleFactor: 1, mobile: false })
  await ev(`${scroll}.scrollTop=0;${scroll}.scrollLeft=0`)
  await choose('select[aria-label="管理方向"]', 'APPTOMG')
  await check('方向筛选仅显示APP→MG的18条定义', `${dialog}.querySelectorAll('tbody tr').length===18&&[...${dialog}.querySelectorAll('tbody tr')].every(row=>row.textContent.includes('APP→MG'))`)
  await edit('input[placeholder="搜索测试点"]', 'fixture_state_05')
  await check('搜索可定位目标测试点而不修改定义', `${dialog}.querySelectorAll('tbody tr').length===1&&${dialog}.querySelector('input[aria-label="state"]').value==='fixture_state_05'&&window.pointsFixture.writes.length===0`)
  await edit('[data-testid="walk-manage-point-5"] input[aria-label="测试点名称"]', 'fixture edited point05')
  await ev(`${button('保存',test('walk-manage-point-5'))}.click()`)
  await wait("window.pointsFixture.writes.some(write=>write.m==='PUT')&&window.pointsFixture.points.find(point=>point.id===5).description==='fixture edited point05'")
  await check('保存只修改当前测试点并保持原方向状态名', "window.pointsFixture.writes.length===1&&window.pointsFixture.points.length===36&&window.pointsFixture.points.find(point=>point.id===5).direction==='APPTOMG'&&window.pointsFixture.points.find(point=>point.id===5).stateName==='fixture_state_05'")
  await edit('input[placeholder="搜索测试点"]', '')
  await ev(`${button('新增测试点')}.click()`)
  await wait(`${dialog}.querySelector('tr[data-new="true"]')`)
  await edit('tr[data-new="true"] input[aria-label="state"]', 'fixture_new_state')
  await edit('tr[data-new="true"] input[aria-label="测试点名称"]', 'fixture new point')
  await edit('tr[data-new="true"] textarea[aria-label="预期字段和值"]', 'isIn=true', true)
  await ev(`${button('保存',`${dialog}.querySelector('tr[data-new="true"]')`)}.click()`)
  await wait("window.pointsFixture.points.some(point=>point.id===1001)")
  await check('新增继承所选方向并按人工点保存，不触发执行', "window.pointsFixture.points.find(point=>point.id===1001).direction==='APPTOMG'&&window.pointsFixture.points.find(point=>point.id===1001).triggerType==='MANUAL'&&window.pointsFixture.writes.every(write=>write.p.includes('/points'))")
  await ev(`${button('删除',test('walk-manage-point-1001'))}.click()`)
  await wait(`${button('确认删除',test('walk-manage-point-1001'))}`)
  await ev(`${button('取消',test('walk-manage-point-1001'))}.click()`)
  await check('取消行内删除保留测试点且不发送DELETE', "window.pointsFixture.points.some(point=>point.id===1001)&&!window.pointsFixture.writes.some(write=>write.m==='DELETE')")
  await ev(`${button('删除',test('walk-manage-point-1001'))}.click()`)
  await ev(`${button('确认删除',test('walk-manage-point-1001'))}.click()`)
  await wait("!window.pointsFixture.points.some(point=>point.id===1001)")
  await check('确认删除仅删目标点，原36条定义保留', "window.pointsFixture.points.length===36&&window.pointsFixture.writes.filter(write=>write.m==='DELETE').length===1")
  await edit('[data-testid="walk-manage-point-5"] input[aria-label="测试点名称"]', 'fixture unsaved edit')
  await ev(`${button('关闭',test('walk-points-footer'))}.click()`)
  await wait(`${button('继续编辑')}`)
  await check('关闭遇未保存内容停留当前弹窗并提示保护', `${dialog}&&${dialog}.textContent.includes('有未保存的内容')&&window.pointsFixture.writes.length===3`)
  await ev(`${button('继续编辑')}.click()`)
  await check('继续编辑保留未保存草稿', `${test('walk-manage-point-5')}.querySelector('input[aria-label="测试点名称"]').value==='fixture unsaved edit'`)
  await ev(`${button('关闭',test('walk-points-footer'))}.click()`)
  await ev(`${button('放弃并关闭')}.click()`)
  await wait(`!${dialog}`)
  await ev("[...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='测试点管理').click()")
  await wait(`${test('walk-manage-point-5')}`)
  await check('放弃关闭后重开读取已保存版本，未保存草稿不写入', `${test('walk-manage-point-5')}.querySelector('input[aria-label="测试点名称"]').value==='fixture edited point05'&&window.pointsFixture.writes.length===3`)
  const custom = id => `${test('walk-manage-point-'+id)}.querySelector('[role="checkbox"][aria-label="自定义日志关键字"]')`
  const keyword = id => `${test('walk-manage-point-'+id)}.querySelector('input[aria-label="自定义日志关键字内容"]')`
  await check('旧keyword与状态名相同时默认只显示状态框', `${custom(1)}?.getAttribute('aria-checked')==='false'&&!${keyword(1)}`)
  await check('旧keyword为空时默认只显示状态框', `window.pointsFixture.points.find(point=>point.id===11).keyword===''&&${custom(11)}?.getAttribute('aria-checked')==='false'&&!${keyword(11)}`)
  await check('旧keyword与状态名不同时自动展开且保留原值', `${custom(3)}?.getAttribute('aria-checked')==='true'&&${keyword(3)}?.value==='fixture_keyword_03'`)
  await edit('[data-testid="walk-manage-point-1"] input[aria-label="state"]', 'fixture_state_01_updated')
  await ev('window.pointsFixture.holdWrite=true')
  await ev(`${button('保存',test('walk-manage-point-1'))}.click()`)
  await wait('window.pointsFixture.releases.length===1')
  await check('默认模式修改状态名时保存请求中的关键字同步更新', "window.pointsFixture.writes.at(-1).body.stateName==='fixture_state_01_updated'&&window.pointsFixture.writes.at(-1).body.keyword==='fixture_state_01_updated'")
  await check('保存在途时自定义开关、输入及关闭按钮保持禁用', `${custom(1)}.matches(':disabled')&&[...${dialog}.querySelectorAll('tbody input,tbody textarea')].every(input=>input.matches(':disabled'))&&${button('关闭',test('walk-points-footer'))}.disabled`)
  const duringSave = await ev(`${scroll}.scrollTop`)
  await wheel(600)
  await check('保存在途的fieldset禁用不妨碍外层实际滚轮', `${scroll}.scrollTop>${duringSave}`)
  await ev('window.pointsFixture.releases.shift()()')
  await wait("window.pointsFixture.points.find(point=>point.id===1).stateName==='fixture_state_01_updated'")
  await wait(`!${button('关闭',test('walk-points-footer'))}.disabled`)
  await check('默认模式保存后仍折叠且服务端关键字等于新状态名', `!${keyword(1)}&&${custom(1)}.getAttribute('aria-checked')==='false'&&window.pointsFixture.points.find(point=>point.id===1).keyword==='fixture_state_01_updated'`)
  await edit('[data-testid="walk-manage-point-3"] input[aria-label="state"]', 'fixture_state_03_updated')
  await ev(`${button('保存',test('walk-manage-point-3'))}.click()`)
  await wait("window.pointsFixture.points.find(point=>point.id===3).stateName==='fixture_state_03_updated'")
  await check('自定义模式修改状态名时关键字独立保留', `${keyword(3)}?.value==='fixture_keyword_03'&&window.pointsFixture.points.find(point=>point.id===3).keyword==='fixture_keyword_03'`)
  await ev(`${custom(5)}.click()`)
  await wait(`${keyword(5)}`)
  await edit('[data-testid="walk-manage-point-5"] input[aria-label="自定义日志关键字内容"]', 'fixture_custom_05')
  await ev(`${button('保存',test('walk-manage-point-5'))}.click()`)
  await wait("window.pointsFixture.points.find(point=>point.id===5).keyword==='fixture_custom_05'")
  await check('主动展开并编辑自定义关键字后可独立保存', `${custom(5)}.getAttribute('aria-checked')==='true'&&${keyword(5)}?.value==='fixture_custom_05'&&window.pointsFixture.points.find(point=>point.id===5).stateName==='fixture_state_05'`)
  await ev(`${custom(5)}.click()`)
  await check('关闭自定义仅改当前草稿，保存前不改服务端定义', `!${keyword(5)}&&window.pointsFixture.points.find(point=>point.id===5).keyword==='fixture_custom_05'`)
  await ev(`${button('保存',test('walk-manage-point-5'))}.click()`)
  await wait("window.pointsFixture.points.find(point=>point.id===5).keyword==='fixture_state_05'")
  await check('关闭自定义并保存后恢复与状态名相同的默认关键字', `${custom(5)}.getAttribute('aria-checked')==='false'&&!${keyword(5)}&&window.pointsFixture.writes.at(-1).body.keyword==='fixture_state_05'`)
  await ev(`${custom(1)}.click()`); await wait(`${keyword(1)}`)
  await edit('[data-testid="walk-manage-point-1"] input[aria-label="自定义日志关键字内容"]', '')
  await ev(`${button('保存',test('walk-manage-point-1'))}.click()`)
  await wait(`!${keyword(1)}&&!${button('关闭',test('walk-points-footer'))}.disabled`)
  await check('空自定义保存响应回退到状态名后自动收起', `${custom(1)}.getAttribute('aria-checked')==='false'&&window.pointsFixture.points.find(point=>point.id===1).keyword==='fixture_state_01_updated'`)
  await ev(`${custom(1)}.click()`); await wait(`${keyword(1)}`)
  await edit('[data-testid="walk-manage-point-1"] input[aria-label="测试点名称"]', 'fixture same keyword response')
  await ev(`${button('保存',test('walk-manage-point-1'))}.click()`)
  await wait(`!${keyword(1)}&&!${button('关闭',test('walk-points-footer'))}.disabled`)
  await check('同值自定义保存响应重新派生为默认折叠模式', `${custom(1)}.getAttribute('aria-checked')==='false'&&window.pointsFixture.points.find(point=>point.id===1).description==='fixture same keyword response'`)
  await ev(`${button('关闭',test('walk-points-footer'))}.click()`); await wait(`!${dialog}`)
  await ev("[...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='测试点管理').click()")
  // 关窗后重开先等待异步行挂载，不能对尚不存在的行调用querySelector。
  await wait(`${test('walk-manage-point-3')}&&${test('walk-manage-point-1')}`)
  await wait(`${keyword(3)}?.value==='fixture_keyword_03'&&${test('walk-manage-point-1')}?.querySelector('input[aria-label="state"]').value==='fixture_state_01_updated'`)
  await check('重开后保留独立自定义并折叠同值和恢复默认的定义', `${custom(3)}.getAttribute('aria-checked')==='true'&&!${keyword(1)}&&!${keyword(5)}&&${test('walk-manage-point-3')}.querySelector('input[aria-label="state"]').value==='fixture_state_03_updated'`)
  await check('无业务请求、真实设备或未处理浏览器异常', `window.pointsFixture.unexpected.length===0&&${blocked.length}===0&&${errors.length}===0`)
} catch (error) {
  checks.push({ name: '测试点管理专项无异常', passed: false }); console.error(error.stack)
} finally {
  const fixtureState = await ev('window.pointsFixture').catch(() => null)
  const screenshot = await send('Page.captureScreenshot', { format: 'png' }).catch(() => null)
  if (screenshot?.data) await writeFile(join(OUT, 'walkthrough-points.png'), Buffer.from(screenshot.data, 'base64'))
  await writeFile(join(OUT, 'walkthrough-points-ui-results.json'), JSON.stringify({ checks, blocked, errors, fixtureState }, null, 2))
  if (scriptId) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }).catch(() => {})
  ws.close(); await fetch(CDP + '/json/close/' + target.id).catch(() => {})
}
console.log(checks.filter(check => check.passed).length + '/' + checks.length + ' walkthrough points passed')
if (checks.some(check => !check.passed)) process.exitCode = 1
