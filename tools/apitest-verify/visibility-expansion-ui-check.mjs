import { requiredUiUrl, isolatedUiPages } from './isolated-ui.mjs'
// 独立实例与临时记录；不允许在正式端口执行。
import fs from 'node:fs'
const APP=requiredUiUrl('SP_APP_URL'), CDP=requiredUiUrl('SP_CDP'), baseline=process.env.SP_BASELINE==='1'
if(!APP?.startsWith('http://127.0.0.1:18799/')||!CDP?.endsWith(':9335'))throw Error('isolated fixture required')
const targets=await isolatedUiPages(APP, CDP),ws=new WebSocket(targets.find(t=>t.type==='page').webSocketDebuggerUrl)
await new Promise(r=>ws.addEventListener('open',r));let serial=0;const pending=new Map(),checks=[]
ws.addEventListener('message',e=>{const m=JSON.parse(e.data);pending.get(m.id)?.(m);pending.delete(m.id)})
const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++serial;let timer=setTimeout(()=>{pending.delete(id);reject(Error(method+' timeout'))},10000);pending.set(id,m=>{clearTimeout(timer);m.error?reject(Error(JSON.stringify(m.error))):resolve(m.result)});ws.send(JSON.stringify({id,method,params}))})
const ev=async(expression)=>{let r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value}
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const wait=async(exp)=>{for(let i=0;i<100;i++){if(await ev(exp))return;await sleep(80)}throw Error('not ready '+exp)}
const click=async(selector)=>{let p=await ev(`(()=>{let e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});let r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);await send('Input.dispatchMouseEvent',{type:'mouseMoved',...p});await send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...p});await send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...p})}
const clickText=async(text,scope='document')=>{if(scope!=='document')await sleep(500);let selector=await ev(`(()=>{let e=[...${scope}.querySelectorAll('button,[role=option]')].find(x=>x.textContent.trim()===${JSON.stringify(text)});if(!e)throw Error('missing text');e.dataset.fixtureClick='target';return '[data-fixture-click=target]'})()`);await click(selector);await ev("document.querySelector('[data-fixture-click=target]')?.removeAttribute('data-fixture-click')")}
const check=(name,ok,detail)=>{checks.push({name,ok,detail});console.log(ok?'PASS':'FAIL',name,detail??'')}
try{
 const api=async(path,method='GET',body)=>{const r=await fetch('http://127.0.0.1:18799'+path,{method,headers:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});if(!r.ok)throw Error(path+' '+r.status+' '+await r.text());return await r.json()}
 const state=await api('/api/visibility/interfaces/state'),group=state.groups[0].id,env=state.environments[0].id
 const ids=[]
 for(const name of ['批量加入','游戏开始','房间清理']){
  const c=await api('/api/visibility/interfaces/cases','POST',{name,method:'POST',url:'http://127.0.0.1:18888/mock',headers:'{}',body:'{}',expectStatus:'200',expectCode:'0',timeoutMs:3000,enabled:true,insecure:false,groupId:group});ids.push(c.id)
 }
 await api('/api/visibility/interfaces/selection','PUT',{groupId:group,envId:env,caseBatch:ids[0],caseStart:ids[1],caseClear:ids[2],caseEnd:null,caseRunaway:null})
 const options=await api('/api/visibility/options'),game=options.games.find(g=>g.name==='fixture-game')
 await send('Page.enable');await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false})
 await send('Page.addScriptToEvaluateOnNewDocument',{source:`const realFetch=window.fetch;window.fetch=(i,o)=>new URL(typeof i==='string'?i:i.url,location.href).pathname==='/api/devices'?Promise.resolve(new Response('[]',{headers:{'Content-Type':'application/json'}})):realFetch(i,o)`})
 await send('Page.navigate',{url:APP})
 await wait("document.querySelector('[data-testid=visibility-page]')&&document.body.textContent.includes('对局内逃跑玩家标识')")
 const newNames=['大厅版本号 / Ping / 游戏位','大厅队长标识','大厅踢人按钮','大厅玩法设置','对局内设置 / 音效','对局内帮助','大厅背景图','大厅Logo','对局内逃跑玩家标识']
 check('18组含新增9组且大厅与对局明确区分',options.cases.length===18&&await ev(JSON.stringify(newNames)+".every(n=>document.body.textContent.includes(n))"))
 await click('[data-testid=visibility-game-config-'+game.id+']');await wait("!!document.querySelector('input[aria-label=\"显隐游戏逃跑AI UID\"]')")
 for(const [label,text]of [['mgid','1234567'],['房间 ID','fixture-room'],['本机玩家 UID','fixture-self'],['人机数量','1'],['逃跑AI UID','fixture-escape-ai']]){
  await click('input[aria-label="显隐游戏'+label+'"]');await send('Input.insertText',{text})
 }
 await clickText('保存游戏配置');await wait("!document.querySelector('input[aria-label=\"显隐游戏逃跑AI UID\"]')")
 const saved=(await api('/api/visibility/options')).games.find(g=>g.id===game.id)
 check('标签保存逃跑UID与本机参数',saved.runawayUid==='fixture-escape-ai'&&saved.machineUid==='fixture-self'&&saved.roomId==='fixture-room')
 const setCase=async(name)=>{await ev(`(()=>{const l=[...document.querySelectorAll('label')].find(l=>l.textContent.trim().startsWith(${JSON.stringify(name)}));if(!l)throw Error('case missing');l.querySelector('[role=checkbox]').dataset.fixtureCase='target'})()`);await click('[data-fixture-case=target]');await ev("document.querySelector('[data-fixture-case=target]')?.removeAttribute('data-fixture-case')")}
 // 本专项只验证队长/逃跑绑定。基础 READY / JOINED 的独立动作绑定另有专项覆盖。
 await setCase('退出与准备');await setCase('开始游戏')
 const gameCheck='[aria-label="选择 '+game.name+'"]'
 if(await ev("document.querySelector("+JSON.stringify(gameCheck)+")?.getAttribute('aria-checked')==='false'"))await click(gameCheck)
 const confirmState="(()=>{const l=[...document.querySelectorAll('label')].find(l=>l.textContent.includes('已核对所选游戏'));const b=l?.querySelector('[role=checkbox]');return b?b.disabled:null})()"
 await setCase('大厅队长标识');await wait(confirmState+'===false');check('未选逃跑时缺逃跑绑定不阻其它场景',true)
 await setCase('对局内逃跑玩家标识');await wait(confirmState+'===true');check('选逃跑时要求其专用绑定',true)
 await clickText('管理用例与环境');await wait("!!document.querySelector('[aria-label=\"管理组内玩家逃跑用例\"]')")
 check('独立接口管理存在逃跑请求槽',true)
 fs.writeFileSync(process.env.SP_EVIDENCE+'/expansion-ui.json',JSON.stringify(checks,null,2))
 if(checks.some(x=>!x.ok))process.exitCode=1
}catch(error){
 fs.writeFileSync(process.env.SP_EVIDENCE+'/expansion-ui-failure.txt',await ev('document.body.innerText'))
 throw error
}finally{ws.close()}
