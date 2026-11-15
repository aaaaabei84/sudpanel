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
 await send('Page.enable');await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false})
 await send('Page.addScriptToEvaluateOnNewDocument',{source:`
 const originalFetch=window.fetch;
 window.calibrationFixture={points:{settings:{x:100,y:200},gameSettings:{x:500,y:600}},captures:[],trials:[],saves:[],reject:false};
 window.fetch=(input,options)=>{
  const path=new URL(typeof input==='string'?input:input.url,location.href).pathname,f=window.calibrationFixture;
  const reply=(data,status=200)=>Promise.resolve(new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}}));
  if(path==='/api/devices')return reply([{serial:'fixture-phone',status:'device',model:'fixture'}]);
  const view=()=>({gameId:1,gameName:'fixture-game',width:640,height:900,rotation:0,points:f.points});
  if(path.endsWith('/calibration')&&(!options||!options.method||options.method==='GET'))return reply(view());
  if(path==='/api/visibility/calibration/capture'){
   const body=JSON.parse(options.body);f.captures.push(body);const id='shot-'+f.captures.length;f[id]=body.role;
   const canvas=document.createElement('canvas');canvas.width=640;canvas.height=900;const ctx=canvas.getContext('2d');ctx.fillStyle='#20354b';ctx.fillRect(0,0,640,900);ctx.fillStyle='#ffffff';ctx.fillRect(150,660,30,30);
   return reply({id,role:body.role,width:640,height:900,rotation:0,image:canvas.toDataURL('image/png'),point:f.points[body.role]});
  }
  if(path==='/api/visibility/calibration/try'){const body=JSON.parse(options.body);f.trials.push(body);return f.reject?reply({message:'设备方向已变化，请重新截图'},400):reply({sent:true});}
  if(path==='/api/visibility/calibration'&&options?.method==='PUT'){const body=JSON.parse(options.body);f.saves.push(body);f.points[f[body.captureId]]={x:body.x,y:body.y};return reply(view());}
  return originalFetch(input,options);
 }`})
 await send('Page.navigate',{url:APP})
 await wait("!!document.querySelector('[data-testid=visibility-game-config-1]')")
 await click('[data-testid=visibility-game-config-1]')
 await wait("!!document.querySelector('[data-testid=visibility-calibration]')")
 check('两个独立入口都存在',await ev("document.body.textContent.includes('大厅设置 · 读取截图')&&document.body.textContent.includes('对局内设置 · 读取截图')"))
 const pick=async(x,y)=>{
  await wait("document.querySelector('[data-testid=calibration-image]')?.naturalWidth===640")
  const point=await ev(`(()=>{const e=document.querySelector('[data-testid=calibration-image]');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return{x:r.x+r.width*${x},y:r.y+r.height*${y}}})()`)
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});await send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});await send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point})
 }
 await clickText('大厅设置 · 读取截图');await pick(.25,.75)
 check('读取截图不触发手机点击',await ev("calibrationFixture.trials.length===0&&calibrationFixture.captures[0].role==='settings'&&calibrationFixture.captures[0].deviceSerial==='fixture-phone'"))
 await clickText('试点一次');await wait("calibrationFixture.trials.length===1")
 let first=await ev('calibrationFixture.trials[0]')
 check('缩放截图点击换算为原始像素',Math.abs(first.x-160)<=3&&Math.abs(first.y-675)<=3,first)
 check('试点不保存标定',await ev('calibrationFixture.saves.length===0'))
 await wait("document.body.textContent.includes('已发送一次点击')&&!document.body.textContent.includes('正在处理，请稍候')")
 await ev("document.querySelector('[data-testid=calibration-image]').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:2,clientX:0,clientY:0}))")
 check('右键不改变选点',await ev("document.body.textContent.includes('已选 '+calibrationFixture.trials[0].x+', '+calibrationFixture.trials[0].y)"))
 await clickText('保存大厅设置标定');await wait("calibrationFixture.saves.length===1&&!document.querySelector('[data-testid=calibration-image]')")
 await clickText('对局内设置 · 读取截图');await pick(.7,.2)
 await clickText('保存对局内设置标定');await wait("calibrationFixture.saves.length===2&&!document.querySelector('[data-testid=calibration-image]')")
 const state=await ev('calibrationFixture')
 check('大厅和对局内分别保存且不覆盖',state.points.settings.x===first.x&&state.points.settings.y===first.y&&Math.abs(state.points.gameSettings.x-448)<=3&&Math.abs(state.points.gameSettings.y-180)<=3)
 await clickText('大厅设置 · 读取截图');await pick(.5,.5);await clickText('取消本次标定')
 check('取消不覆盖原标定',await ev('calibrationFixture.saves.length===2'))
 await clickText('对局内设置 · 读取截图');await pick(.6,.3)
 await ev('calibrationFixture.reject=true');await clickText('试点一次');await wait("document.body.textContent.includes('设备方向已变化')")
 check('试点失败明确提示且不自动重复',await ev('calibrationFixture.trials.length===2&&calibrationFixture.saves.length===2'))
 await send('Page.captureScreenshot',{format:'png'}).then(r=>fs.writeFileSync(process.env.SP_EVIDENCE+'/calibration-ui.png',Buffer.from(r.data,'base64')))
 fs.writeFileSync(process.env.SP_EVIDENCE+'/calibration-ui.json',JSON.stringify(checks,null,2))
 if(checks.some(x=>!x.ok))process.exitCode=1
}catch(error){fs.writeFileSync(process.env.SP_EVIDENCE+'/calibration-ui-failure.txt',await ev('document.body.innerText'));throw error}finally{ws.close()}
