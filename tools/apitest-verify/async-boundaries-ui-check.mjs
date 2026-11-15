import { requiredUiUrl, isolatedUiPages } from './isolated-ui.mjs'
// 当前真实 App；仅拦截到本地虚构 API，覆盖确认期间换环境和监测同轮微任务竞态。
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
const APP=requiredUiUrl('SP_APP_URL'),CDP=requiredUiUrl('SP_CDP'),OUT=process.env.SP_OUTPUT_DIR||'/tmp/sudpanel-async-boundaries'
for(const value of [APP,CDP]){const u=new URL(value);if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||['18790','9222','9223'].includes(u.port))throw Error('需要独立回环端口')}
await mkdir(OUT,{recursive:true})
const targets=await isolatedUiPages(APP, CDP),ws=new WebSocket(targets.find(target=>target.type==='page').webSocketDebuggerUrl)
await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve);ws.addEventListener('error',reject)})
let sequence=0;const pending=new Map(),checks=[]
ws.addEventListener('message',event=>{const m=JSON.parse(event.data);pending.get(m.id)?.(m);pending.delete(m.id)})
const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(Error(method+' deadline'))},15000);pending.set(id,m=>{clearTimeout(timer);resolve(m)});ws.send(JSON.stringify({id,method,params}))})
const ev=async expression=>{const m=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(m.error||m.result?.exceptionDetails)throw Error(JSON.stringify(m.error||m.result.exceptionDetails));return m.result.result.value}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const wait=async expression=>{for(let i=0;i<180;i++){if(await ev('Boolean('+expression+')'))return;await sleep(50)}throw Error('等待失败 '+expression+'\n'+await ev('document.body.innerText.slice(-1500)'))}
const click=selector=>ev(`document.querySelector(${JSON.stringify(selector)})?.click()`)
const text=(value,root='document')=>ev(`[...${root}.querySelectorAll('button')].find(element=>element.textContent.trim()===${JSON.stringify(value)})?.click()`)
const fill=(selector,value)=>ev(`(()=>{const element=document.querySelector(${JSON.stringify(selector)});if(!element)throw Error('missing control');const proto=element.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(element,${JSON.stringify(String(value))});element.dispatchEvent(new Event(element.tagName==='SELECT'?'change':'input',{bubbles:true}))})()`)
const check=(name,ok)=>{checks.push({name,passed:!!ok});console.log((ok?'PASS ':'FAIL ')+name)}
const injection=`(()=>{
 const f=window.boundaryFixture={deletes:[],writes:[],holdDelete:false,releaseDelete:null,states:0,stateDelivered:false,releaseState:null,releaseOptions:null,mode:'IDLE',profileReads:[],workspaceRevision:0};
 const reply=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
 const profile=env=>({id:'profile-'+env,name:'Profile '+env,kind:'OAUTH2',host:'example.invalid',port:443});
 const state=()=>({sessionId:f.mode==='IDLE'?null:'active-session',status:f.mode,device:'FIXTURE-DEVICE',packageName:f.mode==='IDLE'?'':'com.example.active',sampleIntervalMs:250,samples:[],sampleCount:0,totalSamples:0,recordSampleCount:0,recordCapacity:120000,capacity:300});
 window.confirm=()=>{throw Error('禁止原生确认')};
 window.fetch=async(input,init)=>{const u=new URL(typeof input==='string'?input:input.url,location.href),p=u.pathname,m=init?.method||'GET',body=init?.body?JSON.parse(init.body):null;
  if(u.origin!==location.origin||!p.startsWith('/api/'))throw Error('禁止非本机API');
  if(m!=='GET')f.writes.push({p,m});
  if(p==='/api/meta')return reply({version:'async-boundary-fixture'});
  if(p==='/api/devices')return reply([{serial:'FIXTURE-DEVICE',model:'虚构设备',status:'device'}]);
  if(p==='/api/apitest/envs')return reply([{id:1,name:'环境一',isDefault:true},{id:2,name:'环境二',isDefault:false}]);
  if(p==='/api/apitest/case-groups/ungrouped-environment')return reply({envId:null});
  if(p==='/api/apitest/vars')return reply({base:[],header:[],body:[]});
  if(p==='/api/apitest/sign')return reply({enabled:false,ready:false});
  if(p==='/api/apitest/capabilities')return reply({methods:['GET'],systemVariables:[]});
  if(p.match(/\\/api\\/apitest\\/workspaces\\//)){return reply({id:p.split('/').at(-1),revision:m==='GET'?0:++f.workspaceRevision,content:m==='GET'?null:body.content,updatedAt:new Date().toISOString()})}
  if(p.match(/\\/advanced\\/envs\\/\\d+\\/profiles$/)){const env=Number(p.split('/').at(-2));f.profileReads.push(env);return reply([profile(env)])}
  if(p.match(/\\/advanced\\/envs\\/\\d+\\/profiles\\//)&&m==='DELETE'){f.deletes.push(p);if(f.holdDelete)await new Promise(resolve=>{f.releaseDelete=resolve});return reply({ok:true})}
  if(p==='/api/monitor'){
    f.states++;if(f.states===1)return reply(state());
    if(f.mode==='WAIT_RACE')await new Promise(resolve=>{f.releaseState=()=>{f.mode='RUNNING';resolve()}});
    return {ok:true,status:200,headers:new Headers(),text:async()=>{f.stateDelivered=true;return JSON.stringify(state())}};
  }
  if(p==='/api/monitor/options'){await new Promise(resolve=>{f.releaseOptions=resolve});return {ok:true,status:200,headers:new Headers(),text:async()=>JSON.stringify({defaultPackage:'com.example.default',packages:['com.example.default']})}}
  if(p==='/api/perf/runs/page')return reply({items:[],hasMore:false});
  if(['/api/apitest/cases','/api/apitest/case-groups','/api/apitest/batches','/api/apitest/scenarios','/api/apitest/codes','/api/runs','/api/perf/runs','/api/perf/runs/active'].includes(p))return reply([]);
  return reply({message:'unhandled fixture '+p},404);
 };
})()`
try{
 await send('Page.enable');await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.addScriptToEvaluateOnNewDocument',{source:injection});await send('Page.navigate',{url:new URL('#/apitest',APP).href});
 await wait(`!!document.querySelector('[data-testid=quick-open] [data-slot=card]')`);await click('[data-testid=quick-open] [data-slot=card]');await wait(`!!document.querySelector('[data-testid=quick-env]')`);await fill('[data-testid=quick-env]',1);await text('鉴权');await fill('[aria-label="鉴权方式"]','OAUTH2');await wait(`document.querySelector('[aria-label="OAUTH2 profile"]')?.querySelector('option[value="profile-1"]')`);await fill('[aria-label="OAUTH2 profile"]','profile-1');
 await text('删除当前profile');await wait(`!!document.querySelector('[data-testid=action-confirmation]')`);check('profile删除使用平台内异步确认，未提前发送DELETE',await ev(`window.boundaryFixture.deletes.length===0&&document.querySelector('[data-testid=http-profile-oauth2]').querySelector('select').disabled`));
 await fill('[data-testid=quick-env]',2);await wait(`document.querySelector('[data-testid=http-profile-oauth2]').textContent.includes('环境 #2')`);await text('确认',`document.querySelector('[data-testid=action-confirmation]')`);await wait(`!document.querySelector('[data-testid=action-confirmation]')`);await sleep(100);check('确认期间环境改变，不向旧环境或新环境误发DELETE',await ev('window.boundaryFixture.deletes.length===0'));
 await wait(`document.querySelector('[aria-label="OAUTH2 profile"]')?.querySelector('option[value="profile-2"]')`);await fill('[aria-label="OAUTH2 profile"]','profile-2');await text('删除当前profile');await wait(`!!document.querySelector('[data-testid=action-confirmation]')`);await text('取消',`document.querySelector('[data-testid=action-confirmation]')`);await wait(`!document.querySelector('[data-testid=action-confirmation]')`);check('profile取消删除保留当前选择且不写服务器',await ev(`window.boundaryFixture.deletes.length===0&&document.querySelector('[aria-label="OAUTH2 profile"]').value==='profile-2'`));
 await ev('window.boundaryFixture.holdDelete=true');await text('删除当前profile');await wait(`!!document.querySelector('[data-testid=action-confirmation]')`);await text('确认',`document.querySelector('[data-testid=action-confirmation]')`);await wait(`typeof window.boundaryFixture.releaseDelete==='function'`);await fill('[data-testid=quick-env]',1);await wait(`document.querySelector('[aria-label="OAUTH2 profile"]')?.querySelector('option[value="profile-1"]')`);await fill('[aria-label="OAUTH2 profile"]','profile-1');await ev('window.boundaryFixture.releaseDelete()');await sleep(120);check('旧环境DELETE迟到响应不清空新环境选择或草稿',await ev(`window.boundaryFixture.deletes.length===1&&window.boundaryFixture.deletes[0].includes('/envs/2/')&&document.querySelector('[aria-label="OAUTH2 profile"]').value==='profile-1'`));
 // 直接离开请求窗口，经过真实页面可见性控制，不持有任何业务请求。
 await send('Page.navigate',{url:new URL('#/monitor',APP).href});await wait(`!!document.querySelector('[data-testid=monitor-page]')`);await wait(`typeof window.boundaryFixture.releaseOptions==='function'`);await ev(`window.boundaryFixture.mode='WAIT_RACE'`);await wait(`typeof window.boundaryFixture.releaseState==='function'`);
 await ev(`(async()=>{window.boundaryFixture.releaseState();for(let i=0;i<30;i++)await Promise.resolve();window.boundaryFixture.optionReleaseEvidence={delivered:window.boundaryFixture.stateDelivered,beforeCommit:document.querySelector('[data-testid=monitor-state]').textContent==='未开始'};window.boundaryFixture.releaseOptions()})()`);await wait(`document.querySelector('[data-testid=monitor-package]').value==='com.example.active'`);await sleep(100);check('活动监测状态与默认包名同轮到达时，以同步快照为准',await ev(`window.boundaryFixture.optionReleaseEvidence.delivered&&window.boundaryFixture.optionReleaseEvidence.beforeCommit&&document.querySelector('[data-testid=monitor-package]').value==='com.example.active'&&document.querySelector('[data-testid=monitor-package]').disabled&&document.querySelector('[data-testid=monitor-state]').textContent==='监测中'`));
 check('除已确认profile删除和本机草稿外，没有启动采样或业务写入',await ev(`window.boundaryFixture.writes.every(write=>write.m==='PUT'&&write.p.includes('/workspaces/')||write.m==='DELETE'&&write.p==='/api/apitest/advanced/envs/2/profiles/profile-2')`));
}catch(error){check('异步边界专项无异常',false);console.error(error.stack)}finally{
 const shot=await send('Page.captureScreenshot',{format:'png'}).catch(()=>null);if(shot?.result?.data)await writeFile(join(OUT,'async-boundaries.png'),Buffer.from(shot.result.data,'base64'));
 const fixture=await ev(`({writes:window.boundaryFixture?.writes,optionReleaseEvidence:window.boundaryFixture?.optionReleaseEvidence})`).catch(()=>null);
 await writeFile(join(OUT,'async-boundaries-results.json'),JSON.stringify({checks,fixture},null,2));ws.close();
}
console.log(checks.filter(check=>check.passed).length+'/'+checks.length+' passed');if(checks.some(check=>!check.passed))process.exitCode=1
