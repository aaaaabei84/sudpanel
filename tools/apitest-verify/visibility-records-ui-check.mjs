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
 await send('Page.enable');await send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false})
 await send('Page.addScriptToEvaluateOnNewDocument',{source:`
 localStorage.setItem('sudpanel.visibility.current.v1','00000000-0000-4000-8000-000000000001');
 window.recordDeletes=0;const original=window.fetch;
 window.fetch=async(input,init)=>{const url=new URL(typeof input==='string'?input:input.url,location.href),method=init?.method??'GET';
 if(url.pathname==='/api/devices')return new Response('[]',{headers:{'Content-Type':'application/json'}});
 if(url.pathname.startsWith('/api/visibility/runs/')&&method==='DELETE')window.recordDeletes++;
 if(/^\\/api\\/visibility\\/runs\\/[a-f0-9-]{36}$/.test(url.pathname)&&method==='GET')await new Promise(r=>setTimeout(r,1200));
 return original(input,init)};
 `})
 await send('Page.navigate',{url:APP})
 await wait("document.querySelector('#visibility-history')?.textContent.includes('fixture A')&&document.querySelectorAll('textarea').length===4")
 await ev("document.querySelector('#visibility-history').scrollIntoView({block:'center'})")
 await sleep(150)
 const before=await ev("({scroll:document.querySelector('main.overflow-auto').scrollTop,height:document.querySelector('main.overflow-auto').scrollHeight})")
 await click('#visibility-history');await wait("!!document.querySelector('[role=option]')")
 await ev("(()=>{let e=[...document.querySelectorAll('[role=option]')].find(x=>x.textContent.includes('fixture B'));e.dataset.fixtureOption='b'})()")
 await click('[data-fixture-option=b]');await sleep(120)
 const after=await ev("({scroll:document.querySelector('main.overflow-auto').scrollTop,height:document.querySelector('main.overflow-auto').scrollHeight,cards:document.querySelectorAll('textarea').length})")
 check('切记录时保留详情高度及当前位置',after.cards===4&&Math.abs(after.scroll-before.scroll)<8,{before,after})
 if(baseline){fs.writeFileSync(process.env.SP_EVIDENCE+'/baseline-ui.json',JSON.stringify(checks,null,2));process.exitCode=0}
 else{
 await wait("!document.querySelector('[role=option]')");await sleep(1400)
 const stable=await ev("document.querySelector('main.overflow-auto').scrollTop");check('刷新详情后仍不跳顶',Math.abs(stable-before.scroll)<8,stable)
 await clickText('删除记录');await wait("!!document.querySelector('[data-testid=action-confirmation]')")
 await clickText('取消',"document.querySelector('[data-testid=action-confirmation]')");await sleep(100)
 check('取消不发送删除',await ev('window.recordDeletes===0'))
 await clickText('删除记录');await clickText('确认',"document.querySelector('[data-testid=action-confirmation]')")
 await wait("window.recordDeletes===1&&document.querySelector('#visibility-history')?.textContent.includes('fixture A')&&!document.querySelector('[data-testid=action-confirmation]')")
 let rows=await(await fetch('http://127.0.0.1:18799/api/visibility/runs')).json()
 check('只删除选中B并切到A',rows.length===1&&rows[0].gameName==='fixture A',rows.map(r=>r.gameName))
 await clickText('删除记录');await clickText('确认',"document.querySelector('[data-testid=action-confirmation]')")
 await wait("window.recordDeletes===2&&document.querySelector('#visibility-history')?.textContent.includes('暂无运行记录')")
 rows=await(await fetch('http://127.0.0.1:18799/api/visibility/runs')).json()
 check('删除最后一条清空详情与本地选中ID',rows.length===0&&await ev("document.querySelectorAll('textarea').length===0&&!localStorage.getItem('sudpanel.visibility.current.v1')"))
 fs.writeFileSync(process.env.SP_EVIDENCE+'/ui-result.json',JSON.stringify(checks,null,2))
 if(checks.some(x=>!x.ok))process.exitCode=1
 }
}catch(error){
 const state=await ev("({deletes:window.recordDeletes,selection:document.querySelector('#visibility-history')?.textContent,dialogs:[...document.querySelectorAll('[data-testid=action-confirmation]')].map(e=>({state:e.dataset.state,text:e.textContent})),text:document.body.innerText.slice(-6500)})")
 fs.writeFileSync(process.env.SP_EVIDENCE+'/ui-failure.json',JSON.stringify(state,null,2))
 const shot=await send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(process.env.SP_EVIDENCE+'/ui-failure.png',Buffer.from(shot.data,'base64'))
 throw error
}finally{ws.close()}
