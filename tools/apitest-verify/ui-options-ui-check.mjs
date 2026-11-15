import { requiredUiUrl } from './isolated-ui.mjs'
// UI options and evidence regression: synthetic API only, real pointer input, isolated static origin.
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
const pending = new Map(), checks = [], blocked = [], errors = [], observations = {}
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
const check = async (name, expression) => {
 const passed = typeof expression === 'string' ? !!await ev(expression) : !!expression
 checks.push({ name, passed }); console.log((passed ? 'PASS ' : 'FAIL ') + name)
}
const click = async (text, within = 'document') => {
  const expr=`[...${within}.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)})`
  await wait(expr);await ev(`${expr}.click()`);await sleep(65)
}
const close = async () => {for(const type of ['keyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await sleep(100)}
const rect = selector => ev(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,cx:r.x+r.width/2,cy:r.y+r.height/2,offsetTop:document.querySelector(${JSON.stringify(selector)}).offsetTop}})()`)
const move = async point => {await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.cx??point.x,y:point.cy??point.y});await sleep(130)}
// 弹窗进场缩放属于打开动画；基准须在它结束后记录，不能把进场收敛误判为悬停位移。
const settled = selector => wait(`document.querySelector(${JSON.stringify(selector)})?.getAnimations().every(a=>a.playState!=='running')`)
const shot = async name => {const result=await send('Page.captureScreenshot',{format:'png'});await writeFile(join(OUT,name+'.png'),Buffer.from(result.data,'base64'))}
const observe = selector => ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)}),r=e.getBoundingClientRect(),s=getComputedStyle(e),p=getComputedStyle(e,'::after'),t=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {appearance:{...document.documentElement.dataset},element:e.outerHTML.slice(0,1800),target:t?.outerHTML.slice(0,600),rect:{x:r.x,y:r.y,w:r.width,h:r.height},style:{transform:s.transform,scale:s.scale,filter:s.filter,opacity:s.opacity},pseudo:{display:p.display,opacity:p.opacity,transform:p.transform},animations:e.getAnimations().map(a=>({state:a.playState,time:a.currentTime})),refraction:e.style.getPropertyValue('--liquid-refraction')}})()`)
const fixture=String.raw`(()=>{
 const f=window.optionsFixture={unexpected:[],writes:[],details:[],gates:[],hold:null,fail:null};
 const real=window.fetch.bind(window),reply=(x,status=200)=>new Response(JSON.stringify(x),{status,headers:{'Content-Type':'application/json'}});
 const record=id=>({id,caseId:1,caseName:'fixture history '+id,ts:'2026-10-25T08:00:00',method:'GET',url:'https://example.invalid/fixture',httpStatus:200,verdict:'PASS',elapsedMs:23,reqHeaders:'X-Fixture: yes',reqBody:'{"fixture":"REQUEST_'+id+'"}',respHeaders:'Content-Type: application/json',respBody:'{"fixture":"DETAIL_'+id+'"}',assertsResult:'[]',metadata:'{}'});
 window.fetch=async(input,init)=>{
  const u=new URL(typeof input==='string'?input:input.url,location.href),p=u.pathname,m=init?.method||'GET',body=init?.body?JSON.parse(init.body):null;
  if(!p.startsWith('/api/'))return real(input,init);
  if(u.origin!==location.origin){f.unexpected.push({p,m});throw Error('external forbidden')}
  if(p.startsWith('/api/apitest/workspaces/')){if(m==='PUT'){f.writes.push({p,m});return reply({id:p.split('/').pop(),revision:1,content:body.content})}return reply({revision:0,content:null})}
  if(m!=='GET'){f.unexpected.push({p,m});return reply({message:'business mutation forbidden'},409)}
  if(p==='/api/meta')return reply({version:'options-fixture'});
  if(p==='/api/devices')return reply([{serial:'fixture-device',model:'Fixture',status:'device'}]);
  if(p==='/api/appearance')return reply({revision:0,configured:false,settings:{schemaVersion:1,mode:'dark',backgroundA:'#93c5fd',backgroundB:'#f9a8d4',accent:'#2563eb',surfaceOpacity:45,blur:20,radius:24,shadow:45,reducedEffects:false},background:null});
  if(p==='/api/apitest/envs')return reply([{id:1,name:'Fixture environment',isDefault:true,sortOrder:0}]);
  if(p==='/api/apitest/case-groups')return reply([{id:1,name:'Fixture group',envId:1,sortOrder:0}]);
  if(p==='/api/apitest/case-groups/ungrouped-environment')return reply({envId:1});
  if(p==='/api/apitest/cases')return reply([1,2,3].map(id=>({id,name:'Fixture case '+id,method:'GET',url:'https://example.invalid/'+id,headers:'',body:'{}',note:'',enabled:true,groupId:1,asserts:'[]',options:null,expectStatus:200,timeoutMs:10000})));
  if(p==='/api/apitest/vars')return reply({base:[],header:[],body:[]});
  if(p==='/api/apitest/sign')return reply({enabled:false,secretSaved:false});
  if(p==='/api/apitest/capabilities')return reply({methods:['GET','POST'],bodyTypes:['NONE','JSON','RAW'],authTypes:['NONE','INHERIT'],systemVariables:[],assertionOps:[],extractorSources:[]});
  if(p==='/api/apitest/history')return reply({items:Array.from({length:50},(_,i)=>record(200-i)),nextBeforeId:null});
  if(p.startsWith('/api/apitest/history/')){
   const id=Number(p.split('/').pop());f.details.push(id);
   if(f.hold===id){f.hold=null;await new Promise(resolve=>f.gates.push(resolve))}
   if(f.fail===id){f.fail=null;return reply({message:'FIXTURE_DETAIL_FAILED'},503)}
   return reply(record(id));
  }
  if(p==='/api/apitest/report-policy')return reply({paths:[]});
  if(p==='/api/perf/games')return reply([{id:1,name:'Fixture game',shortName:'Fixture game',sortOrder:0}]);
  if(p==='/api/perf/options'||p==='/api/perf/ai-room')return reply({});
  if(p==='/api/perf/runs/page')return reply({items:[],hasMore:false,nextCursor:null});
  if(['/api/apitest/codes','/api/apitest/codes/scopes','/api/apitest/scenarios','/api/apitest/batches','/api/apitest/batches/active','/api/apitest/execs/recent','/api/apitest/baselines','/api/perf/button-groups','/api/perf/runs','/api/perf/runs/active','/api/points','/api/runs','/api/configs','/api/logcat/keywords'].includes(p))return reply([]);
  f.unexpected.push({p,m});return reply({message:'UNHANDLED '+p},404);
 };
})()`
const detail=`document.querySelector('[data-testid="history-detail-dialog"]')`
const history=`[...document.querySelectorAll('[data-slot="dialog-content"]')].find(d=>d.querySelector('h2')?.textContent==='接口历史检索与证据')`
try{
 await send('Page.enable');await send('Page.bringToFront');await send('Emulation.setFocusEmulationEnabled',{enabled:true});await send('Runtime.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
 await send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
 scriptId=(await send('Page.addScriptToEvaluateOnNewDocument',{source:fixture})).identifier;
 await send('Page.navigate',{url:APP+'#/apitest'});await wait("document.querySelector('[data-testid=quick-open]')");
 await wait("document.querySelectorAll('[data-slot=sidebar-menu-button]').length>=6&&document.documentElement.dataset.appearance&&document.documentElement.dataset.reducedEffects==='false'");
 const nav='[data-slot="sidebar-menu-button"]';
 const base=await rect(nav),textBefore=await ev(`(()=>{const e=document.querySelector('${nav}').querySelector('span'),r=e.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height}})()`);
 await move(base);
 await wait(`document.querySelector('${nav}').dataset.liquidOptionActive==='true'&&parseFloat(getComputedStyle(document.querySelector('${nav}'),'::after').opacity)>.5`);
 observations.nav={before:base,textBefore,after:await observe(nav)};await shot('nav-hover');
 await check('导航悬停激活液态玻璃底板',`document.querySelector('${nav}').dataset.liquidOptionActive==='true'&&parseFloat(getComputedStyle(document.querySelector('${nav}'),'::after').opacity)>.5`);
 await check('选项玻璃形变时文字同步位移且字形尺寸不变',`(()=>{const e=document.querySelector('${nav}'),s=getComputedStyle(e),p=getComputedStyle(e,'::after'),m=new DOMMatrixReadOnly(p.transform),r=e.getBoundingClientRect(),t=e.querySelector('span').getBoundingClientRect();return s.transform==='none'&&s.scale==='none'&&Math.abs(m.d-1)>.005&&Math.abs(r.width-${base.width})<.1&&Math.abs((t.y-${textBefore.y})-(r.y-${base.y}))<.1&&Math.abs(t.width-${textBefore.w})<.1})()`);
 const trace=[];
 for(let i=0;i<18;i++){
  const nodes=await ev(`[...document.querySelectorAll('${nav}')].map(e=>{const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})`);
  await move(nodes[i%nodes.length]);
  trace.push(await ev(`({motion:document.querySelectorAll('[data-liquid-motion]').length,active:document.querySelectorAll('[data-liquid-option-active]').length,hash:location.hash})`));
 }
 await check('连续划过导航仅一个当前选项且不误导航',trace.every(t=>t.motion===0&&t.active===1&&t.hash==='#/apitest'));
 await move({x:1439,y:1});await wait(`!document.querySelector('[data-liquid-option-motion]')`);
 await check('移出后回弹清理且无残留文字transform',`document.querySelectorAll('[data-liquid-option-motion]').length===0&&getComputedStyle(document.querySelector('${nav}')).transform==='none'`);
 await ev("document.documentElement.dataset.reducedEffects='true'");await move(base);
 await check('减少特效关闭小选项形变且文字保持原尺寸',`!document.querySelector('[data-liquid-option-motion]')&&getComputedStyle(document.querySelector('${nav}'),'::after').display==='none'&&getComputedStyle(document.querySelector('${nav}')).scale==='none'`);
 await ev("document.documentElement.dataset.reducedEffects='false'");await move({x:1439,y:1});await move(base);
 await wait(`document.querySelector('${nav}').dataset.liquidOptionActive==='true'`);
 await check('恢复特效后重新进入选项可正常放大',`Math.abs(new DOMMatrixReadOnly(getComputedStyle(document.querySelector('${nav}'),'::after').transform).d-1)>.005`);
 await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});await sleep(50);await move(base);await wait(`!document.querySelector('[data-liquid-option-motion]')&&!document.querySelector('${nav}').style.getPropertyValue('--liquid-refraction')`);
 observations.systemReduce=await ev(`({matches:matchMedia('(prefers-reduced-motion: reduce)').matches,moving:document.querySelectorAll('[data-liquid-option-motion]').length,filter:document.querySelector('${nav}').style.getPropertyValue('--liquid-refraction'),dataset:{...document.querySelector('${nav}').dataset}})`);await check('系统减少动态效果清理已有小选项弹簧和玻璃滤镜',`!document.querySelector('[data-liquid-option-motion]')&&!document.querySelector('${nav}').style.getPropertyValue('--liquid-refraction')`);
 await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});await move({x:1439,y:1});await move(base);
 await wait(`document.querySelector('${nav}').dataset.liquidOptionActive==='true'`);
 await check('系统恢复动态效果后不会留下失效悬停状态',`Math.abs(new DOMMatrixReadOnly(getComputedStyle(document.querySelector('${nav}'),'::after').transform).d-1)>.005`);
 await move({x:1439,y:1});await wait(`!document.querySelector('[data-liquid-option-motion]')`);
 await ev(`document.querySelector('[data-testid=quick-open] [data-slot=card]').click()`);await wait("document.querySelector('[data-testid=quick-env]')");
 await settled('[data-slot="dialog-content"]');
 await wait(`document.querySelector('[data-slot=dialog-content]').style.getPropertyValue('--liquid-refraction').includes('url(')`);
 const panel=await ev(`(()=>{const e=document.querySelector('[data-slot=dialog-content]'),r=e.getBoundingClientRect();return{x:r.x,y:r.y,w:r.width,h:r.height,transform:getComputedStyle(e).transform,filter:e.style.getPropertyValue('--liquid-refraction')}})()`);
 const head=await rect('[data-slot="dialog-header"]');await move(head);
 for(const type of ['mousePressed','mouseMoved','mouseReleased'])await send('Input.dispatchMouseEvent',{type,x:head.cx+(type==='mouseMoved'?32:0),y:head.cy+(type==='mouseMoved'?12:0),button:type==='mouseMoved'?'left':'left',buttons:type==='mouseReleased'?0:1,clickCount:1});
 await sleep(250);
 observations.panel={before:panel,after:await observe('[data-slot="dialog-content"]')};
 await check('大弹窗轻微回弹不缩放字形且不改变原定位与材质',`(()=>{const e=document.querySelector('[data-slot=dialog-content]'),r=e.getBoundingClientRect();return ${JSON.stringify(panel.filter)}.includes('url(')&&e.dataset.liquidMotion==='true'&&Math.abs(r.x-${panel.x})<=2&&Math.abs(r.y-${panel.y})<=2&&getComputedStyle(e).transform===${JSON.stringify(panel.transform)}&&e.style.getPropertyValue('--liquid-refraction')===${JSON.stringify(panel.filter)}})()`);
 const tabs='[data-liquid-option="request-tab"]';await move(await rect(tabs));
 await check('请求子页签有玻璃放大反馈',`document.querySelector('${tabs}').dataset.liquidOptionActive==='true'&&Math.abs(new DOMMatrixReadOnly(getComputedStyle(document.querySelector('${tabs}'),'::after').transform).d-1)>.005`);
 await click('请求头');await check('玻璃底板不拦截页签点击',`[...document.querySelectorAll('${tabs}')].find(e=>e.textContent==='请求头').getAttribute('aria-pressed')==='true'`);
 await close();await wait("!document.querySelector('[data-testid=quick-env]')");
 await ev(`[...document.querySelectorAll('[data-slot=card]')].find(e=>e.innerText.includes('用例管理')).click()`);await wait("document.querySelector('[data-liquid-option=case-row]')");
 await settled('[data-slot="dialog-content"]');
 const row='[data-liquid-option="case-row"]';const rowBefore=await rect(row);await move(rowBefore);
 observations.case={before:rowBefore,after:await observe(row)};await shot('case-hover');
 await check('用例行有液态底板放大且列表不重排',`(()=>{const e=document.querySelector('${row}'),r=e.getBoundingClientRect(),m=new DOMMatrixReadOnly(getComputedStyle(e,'::after').transform);return e.dataset.liquidOptionActive==='true'&&Math.abs(m.d-1)>.005&&e.offsetTop===${rowBefore.offsetTop}&&Math.abs(r.height-${rowBefore.height})<.1&&getComputedStyle(e).transform==='none'})()`);
 await ev("document.querySelector('[data-testid=case-pick-1]').click()");await check('悬停后用例选择仍正常且没有发送业务请求',`document.querySelector('[data-testid=case-pick-1]').getAttribute('data-state')==='checked'&&window.optionsFixture.unexpected.length===0`);
 await close();await wait(`!document.querySelector('[data-liquid-option=case-row]')`);
 await click('历史检索与对比');await wait(`${history}?.querySelectorAll('tbody tr').length===50`);
 const scrollBefore=await ev(`${history}.children[1].scrollTop`);
 await ev('window.optionsFixture.hold=200');await click('详情',history);await wait(`${detail}&&${detail}.innerText.includes('正在加载')`);
 await check('点击长列表详情立即显示独立可见加载弹窗',`(()=>{const e=${detail},r=e.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight&&window.optionsFixture.gates.length===1})()`);
 await ev('window.optionsFixture.gates.shift()()');await wait(`${detail}.innerText.includes('DETAIL_200')`);
 await check('详情显示点击的记录且默认不自动执行请求',`${detail}.innerText.includes('记录 #200')&&window.optionsFixture.details.join(',')==='200'`);
 await click('关闭详情',detail);await wait(`!${detail}`);
 await check('关闭详情保留历史列表和原滚动位置',`${history}?.querySelectorAll('tbody tr').length===50&&Math.abs(${history}.children[1].scrollTop-${scrollBefore})<2`);
 await ev('window.optionsFixture.hold=200');await click('详情',history);await wait('window.optionsFixture.gates.length===1');await click('关闭详情',detail);await wait(`!${detail}`);await ev('window.optionsFixture.gates.shift()()');await sleep(100);
 await check('关闭后迟到详情响应不会复活弹窗',`!${detail}`);
 await ev('window.optionsFixture.fail=200');await click('详情',history);await wait(`${detail}?.innerText.includes('详情加载失败')`);
 await check('详情失败有可见错误与重试入口',`${detail}.querySelector('[role=alert]')&&${detail}.innerText.includes('重试详情')`);
 await click('重试详情',detail);await wait(`${detail}.innerText.includes('DETAIL_200')`);
 await send('Emulation.setDeviceMetricsOverride',{width:420,height:800,deviceScaleFactor:1,mobile:false});await sleep(100);
 await check('窄窗口详情和关闭区在视口内且正文独立滚动',`(()=>{const d=${detail},r=d.getBoundingClientRect(),s=d.querySelector('[data-testid=history-detail-scroll]');return r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight&&s.clientHeight<d.clientHeight})()`);
 await close();await wait(`!${detail}`);await close();await wait(`!${history}`);
 await send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});await click('上报查询');await wait("document.querySelectorAll('[data-log-level]').length===6");
 await wait(`document.querySelector('[data-log-level=V]').dataset.liquidOptionGlass==='true'`);await settled('[data-log-level=V]');
 const level=await ev(`(()=>{const e=document.querySelector('[data-log-level=V]'),s=getComputedStyle(e);return {background:s.backgroundColor,border:s.borderStyle,color:s.color}})()`);
 await check('级别默认透明并显示蓝勾与计数',`(()=>{const e=document.querySelector('[data-log-level=V]');return e.getAttribute('aria-pressed')==='true'&&getComputedStyle(e).backgroundColor==='rgba(0, 0, 0, 0)'&&getComputedStyle(e.querySelector('svg')).stroke==='rgb(41, 151, 255)'&&document.body.innerText.includes('已选 6/6 级别')})()`);
 await ev("document.querySelector('[data-log-level=V]').click()");await settled('[data-log-level=V]');
 observations.levelToggle={before:level,after:await ev(`(()=>{const e=document.querySelector('[data-log-level=V]'),s=getComputedStyle(e);return{pressed:e.getAttribute('aria-pressed'),svg:!!e.querySelector('svg'),border:s.borderStyle,background:s.backgroundColor,glass:e.dataset.liquidOptionGlass,count:document.body.innerText.includes('已选 5/6 级别')}})()`)};await check('取消级别移除蓝勾并继续保持透明',`(()=>{const e=document.querySelector('[data-log-level=V]'),s=getComputedStyle(e);return e.getAttribute('aria-pressed')==='false'&&!e.querySelector('svg')&&s.backgroundColor==='rgba(0, 0, 0, 0)'&&(s.outlineStyle==='none'||parseFloat(s.outlineWidth)===0)&&document.body.innerText.includes('已选 5/6 级别')})()`);
 for(const lv of ['D','I','W','E','F'])await ev(`document.querySelector('[data-log-level=${lv}]').click()`);
 await check('全部取消仍明确保留原来的全部显示语义',`document.body.innerText.includes('未勾选，显示全部级别')`);
 await shot('log-levels');await click('性能测试');await wait("document.querySelector('[data-liquid-option=game-row]')");
 await ev(`[...document.querySelectorAll('button')].find(b=>b.title==='设置推送配置（身份/房间号/真人数/人机数/等级/时长/模板）').click()`);await wait("document.querySelector('[data-testid=perf-game-config-dialog]')");
 for(const [w,h] of [[1440,759],[1024,640],[420,800]]){
  await send('Emulation.setDeviceMetricsOverride',{width:w,height:h,deviceScaleFactor:1,mobile:false});await sleep(100);
  await check(`${w}×${h} 性能配置按钮不越过边线`, `(()=>{const d=document.querySelector('[data-testid=perf-game-config-dialog]'),r=d.getBoundingClientRect(),f=d.querySelector('[data-testid=perf-game-config-footer]'),buttons=[...f.querySelectorAll('button')];return r.top>=0&&r.bottom<=innerHeight&&buttons.every(b=>{const a=b.getBoundingClientRect();return a.top>=r.top&&a.bottom<=r.bottom-8})&&getComputedStyle(f).margin==='0px'})()`);
 }
 await shot('perf-footer');await close();
 await check('全程没有未配置API、外部请求或浏览器异常',`window.optionsFixture.unexpected.length===0&&${blocked.length}===0&&${errors.length}===0`);
}catch(error){checks.push({name:'界面六项专项完整执行',passed:false,error:String(error.stack||error)});console.error(error.stack||error);console.error(await ev('JSON.stringify(window.optionsFixture)'))}
finally{
 observations.finalDiagnostics=await ev(`({visible:document.visibilityState,focused:document.hasFocus(),reduced:matchMedia('(prefers-reduced-motion: reduce)').matches,root:{...document.documentElement.dataset},moving:[...document.querySelectorAll('[data-liquid-option-motion]')].map(e=>e.textContent.slice(0,30)),nav:[...document.querySelectorAll('[data-slot=sidebar-menu-button]')].map(e=>({text:e.textContent,filter:e.style.getPropertyValue('--liquid-refraction'),glass:e.dataset.liquidOptionGlass}))})`).catch(()=>null);
 const screenshot=await send('Page.captureScreenshot',{format:'png'}).catch(()=>null);if(screenshot?.data)await writeFile(join(OUT,'ui-options.png'),Buffer.from(screenshot.data,'base64'));
 await writeFile(join(OUT,'ui-options-results.json'),JSON.stringify({checks,observations,blocked,errors,fixture:await ev('window.optionsFixture').catch(()=>null)},null,2));
 if(scriptId)await send('Page.removeScriptToEvaluateOnNewDocument',{identifier:scriptId}).catch(()=>{});ws.close();await fetch(CDP+'/json/close/'+target.id).catch(()=>{});
}
console.log(checks.filter(c=>c.passed).length+'/'+checks.length+' UI options passed');if(checks.some(c=>!c.passed))process.exitCode=1;
