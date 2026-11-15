import { requiredUiUrl } from './isolated-ui.mjs'
// 常态玻璃、轻悬停/强点击及真实5秒设备轮询的回归。全API夹具，不触正式数据或手机。
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pixels } from './png-pixels.mjs'

const HERE = dirname(fileURLToPath(import.meta.url)), APP = requiredUiUrl('SP_APP_URL'), CDP = requiredUiUrl('SP_CDP'), OUT = process.env.SP_OUTPUT_DIR
for (const raw of [APP, CDP]) { const u = new URL(raw); if (u.hostname !== '127.0.0.1' || u.protocol !== 'http:' || ['18790', '9222', '9223'].includes(u.port)) throw Error('需要独立本机端口') }
await mkdir(OUT, { recursive: true })
const target = await (await fetch(CDP + '/json/new?about:blank', { method: 'PUT' })).json(), ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
let sequence = 0, injection
const pending = new Map(), checks = [], errors = [], blocked = [], observations = {}
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error('CDP deadline ' + method)) }, 40000)
  pending.set(id, m => { clearTimeout(timer); m.error ? reject(Error(JSON.stringify(m.error))) : resolve(m.result) }); ws.send(JSON.stringify({ id, method, params }))
})
const ev = async expression => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails)); return r.result.value }
ws.addEventListener('message', event => {
  const m = JSON.parse(event.data); pending.get(m.id)?.(m); pending.delete(m.id)
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text)
  if (m.method === 'Fetch.requestPaused') {
    const { requestId, request } = m.params, u = new URL(request.url)
    if (u.origin === new URL(APP).origin && u.pathname === '/api/appearance/background') {
      void (async () => { const r = await ev(`appearanceFixture.imageResponse(${JSON.stringify(u.searchParams.get('sha256'))})`); await send('Fetch.fulfillRequest', { requestId, responseCode: r.status, responseHeaders: [{ name: 'Content-Type', value: r.contentType }], body: r.base64 }) })().catch(e => errors.push(e.message)); return
    }
    const safe = u.origin === new URL(APP).origin && !u.pathname.startsWith('/api/')
    if (!safe) blocked.push(u.origin + u.pathname)
    void send(safe ? 'Fetch.continueRequest' : 'Fetch.failRequest', safe ? { requestId } : { requestId, errorReason: 'BlockedByClient' }).catch(e => errors.push(e.message))
  }
})
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const wait = async expression => { const end = Date.now() + 15000; while (Date.now() < end) { try { if (await ev(`Boolean(${expression})`)) return } catch (e) { if (!/context|navigat/i.test(e.message)) throw e } await sleep(60) } throw Error('UI deadline ' + expression) }
const check = async (name, expression, detail) => { const passed = typeof expression === 'string' ? !!await ev(expression) : !!expression; checks.push({ name, passed, detail }); console.log((passed ? 'PASS ' : 'FAIL ') + name) }
const point = expression => ev(`(()=>{const e=${expression},r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`)
const move = async p => send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p })
const clickAt = async p => { await move(p); await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...p }); await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, ...p }) }
const key = async (name, code) => { for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code }) }
const shot = async name => { const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); await writeFile(join(OUT, name + '.png'), Buffer.from(r.data, 'base64')) }
const nav = `[...document.querySelectorAll('[data-slot="sidebar-menu-button"]')].find(e=>e.textContent.includes('实时性能'))`
const refresh = `[...document.querySelectorAll('main button')].find(e=>e.textContent.trim()==='刷新设备')`
const record = async (expression, action) => {
  await move({x:1437,y:3}); await sleep(1800)
  const navMaterials=await ev(`[...document.querySelectorAll('[data-slot=sidebar-menu-button]')].map(e=>e.style.getPropertyValue('--liquid-refraction'))`)
  await ev(`window.dispatchEvent(new Event('focus'));true`);await sleep(400)
  const focusedMaterials=await ev(`[...document.querySelectorAll('[data-slot=sidebar-menu-button]')].map(e=>e.style.getPropertyValue('--liquid-refraction'))`)
  await check('圆角过渡完成后聚焦同步不替换稳定导航材质',navMaterials.length===6&&navMaterials.every(x=>x.includes('url('))&&JSON.stringify(navMaterials)===JSON.stringify(focusedMaterials),{before:navMaterials,after:focusedMaterials})
  await ev(`(()=>{const e=${expression};window.steadyNode=e;const r=e.getBoundingClientRect();window.steadyBase={x:r.x,y:r.y,w:r.width,h:r.height};window.steadyFrames=[];const start=performance.now();window.steadyRecording=new Promise(resolve=>{const tick=t=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e),p=getComputedStyle(e,'::after'),m=p.transform==='none'?null:new DOMMatrixReadOnly(p.transform);steadyFrames.push({t:t-start,x:r.x,y:r.y,w:r.width,h:r.height,sx:m?.a??1,sy:m?.d??1,filter:s.filter,scale:s.scale,display:p.display,opacity:p.opacity});if(t-start<1850)requestAnimationFrame(tick);else resolve(true)};requestAnimationFrame(tick)});return true})()`)
  await action(await point(expression)); await ev('steadyRecording')
  return ev('({base:steadyBase,frames:steadyFrames})')
}
try {
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable'); await send('Network.setCacheDisabled',{cacheDisabled:true}); await send('Page.bringToFront'); await send('Emulation.setFocusEmulationEnabled',{enabled:true}); await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:2,mobile:false}); await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]})
  const fixture=await readFile(join(HERE,'flicker-fixture.js'),'utf8')
  const extra=String.raw`(()=>{const original=window.fetch;window.steadyDevices={reads:[],done:[],online:false};window.fetch=async(input,init)=>{const u=new URL(typeof input==='string'?input:input.url,location.href);if(u.pathname==='/api/devices'){steadyDevices.reads.push(performance.now());await new Promise(r=>setTimeout(r,320));steadyDevices.done.push(performance.now());return new Response(JSON.stringify(steadyDevices.online?[{serial:'MOCK-STEADY',model:'Fixture',status:'device'}]:[]),{headers:{'Content-Type':'application/json'}})}return original(input,init)}})()`
  injection=(await send('Page.addScriptToEvaluateOnNewDocument',{source:fixture+'\n;'+extra})).identifier
  await send('Page.navigate',{url:APP+'#/dashboard'}); await wait(`appearanceFixture?.synthetic&&steadyDevices.done.length>0&&document.body.innerText.includes('未检测到设备')`); await ev('appearanceFixture.seedVisualImage()'); await send('Page.reload'); await wait(`document.documentElement?.dataset.customBackground==='true'&&steadyDevices.done.length>0&&document.body.innerText.includes('未检测到设备')`)
  await move({x:1437,y:3}); await sleep(1800)
  await ev(`(()=>{const e=document.querySelector('main [data-slot=card]'),r=e.getBoundingClientRect();window.steadyHome=e;window.homeTrace={samples:[],added:[],removed:[],readsAtStart:steadyDevices.reads.length};window.homeObserver=new MutationObserver(rs=>{for(const r of rs)for(const [k,nodes] of [['added',r.addedNodes],['removed',r.removedNodes]])for(const n of nodes)if(n instanceof Element)for(const f of [ ...(n.matches('filter')?[n]:[]), ...n.querySelectorAll('filter')])homeTrace[k].push({id:f.id,t:performance.now()})});homeObserver.observe(document.body,{childList:true,subtree:true});const start=performance.now();window.homeRecording=new Promise(resolve=>{const tick=t=>{const r=e.getBoundingClientRect();homeTrace.samples.push({t:t-start,y:r.y,h:r.height,ref:e.style.getPropertyValue('--liquid-refraction'),connected:e.isConnected});if(t-start<16500)requestAnimationFrame(tick);else{homeObserver.disconnect();resolve(true)}};requestAnimationFrame(tick)});return true})()`)
  await shot('home-before-polls')
  const patch=await ev(`(()=>{const r=steadyHome.getBoundingClientRect();return{x:Math.floor(r.x+r.width*.85),y:Math.floor(r.bottom-28),width:24,height:10,scale:1}})()`)
  const brightness=[], started=Date.now()
  while(Date.now()-started<16600){
    const r=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false,clip:patch}),png=Buffer.from(r.data,'base64'),p=pixels(png)
    let total=0;for(let i=0;i<p.data.length;i+=p.channels)total+=p.data[i]*.2126+p.data[i+1]*.7152+p.data[i+2]*.0722
    brightness.push({t:Date.now()-started,mean:total/(p.width*p.height*255)})
    await writeFile(join(OUT,'home-patch-'+String(brightness.length).padStart(3,'0')+'.png'),png);await sleep(180)
  }
  await ev('homeRecording'); await shot('home-after-polls')
  observations.home=await ev('({...homeTrace,reads:steadyDevices.reads,done:steadyDevices.done})')
  const home=observations.home, heights=home.samples.map(s=>s.h), positions=home.samples.map(s=>s.y), ids=new Set(home.samples.map(s=>s.ref))
  await check('空设备首页跨至少3次真实5秒自动刷新',home.reads.length-home.readsAtStart>=3,{reads:home.reads})
  await check('自动刷新中设备卡高度与位置始终稳定',Math.max(...heights)-Math.min(...heights)<.2&&Math.max(...positions)-Math.min(...positions)<.2,{heightRange:[Math.min(...heights),Math.max(...heights)]})
  await check('首页轮询不替换有效玻璃滤镜或重挂卡片',ids.size===1&&!ids.has('')&&home.samples.every(s=>s.connected)&&home.added.length===0&&home.removed.length===0,{ids:[...ids],added:home.added.length,removed:home.removed.length})
  observations.brightness={patch,frames:brightness,maxJump:Math.max(...brightness.slice(1).map((x,i)=>Math.abs(x.mean-brightness[i].mean)))}
  await check('首页跨5秒刷新连续截图无材质明暗闪动',brightness.length>=30&&observations.brightness.maxJump<.02,{frames:brightness.length,maxJump:observations.brightness.maxJump})
  const idle=await ev(`(()=>{const e=${nav},p=getComputedStyle(e,'::after');return{display:p.display,opacity:p.opacity,transform:p.transform,filter:e.style.getPropertyValue('--liquid-refraction')}})()`)
  await check('未悬停时也保持玻璃果冻底板与真实折射',idle.display!=='none'&&Number(idle.opacity)>.95&&idle.filter.includes('url('),idle)
  observations.hover=await record(nav,move)
  const amplitude=r=>Math.max(...r.frames.map(f=>Math.abs(f.y-r.base.y)))
  const hover=amplitude(observations.hover)
  await check('鼠标移入轻弹且不持续跟随抖动',hover>=.5&&hover<=1.25&&Math.abs(observations.hover.frames.at(-1).y-observations.hover.base.y)<.05,{hover})
  await move({x:1437,y:3});await sleep(1800)
  const after=await ev(`(()=>{const e=${nav},p=getComputedStyle(e,'::after');return{display:p.display,opacity:p.opacity,transform:p.transform,filter:e.style.getPropertyValue('--liquid-refraction')}})()`)
  await check('移出后形状和材质保持，悬停高光消失',after.display!=='none'&&Number(after.opacity)>.95&&after.transform===idle.transform&&after.filter===idle.filter,after)
  observations.click=await record(refresh,clickAt)
  const click=amplitude(observations.click)
  await check('真实点击明显回弹，力度大于轻悬停',click>=2&&click>hover*2&&click<5,{hover,click})
  const peaks=[], frames=observations.click.frames
  for(let i=1;i<frames.length-1;i++)if(frames[i].sy>frames[i-1].sy&&frames[i].sy>=frames[i+1].sy&&frames[i].sy-1.06>.001)peaks.push(frames[i].sy-1.06)
  await check('点击产生2至4次逐渐衰减的果冻回弹',peaks.length>=2&&peaks.length<=4&&peaks.slice(1).every((p,i)=>p<peaks[i]*.8),peaks)
  await check('两档回弹均不缩放或滤镜化文字', [observations.hover,observations.click].every(r=>r.frames.every(f=>f.filter==='none'&&f.scale==='none'&&Math.abs(f.w-r.base.w)<.05&&Math.abs(f.h-r.base.h)<.05)))
  await move({x:1437,y:3});await sleep(1800)
  await ev(`window.materialChanges={added:0,removed:0};window.materialObserver=new MutationObserver(rs=>{for(const r of rs)for(const [k,nodes]of [['added',r.addedNodes],['removed',r.removedNodes]])for(const n of nodes)if(n instanceof Element)materialChanges[k]+=(n.matches('filter')?1:0)+n.querySelectorAll('filter').length});materialObserver.observe(document.body,{childList:true,subtree:true});true`)
  for(let i=0;i<6;i++){await move(await point(nav));await sleep(100);await move({x:1437,y:3});await sleep(200)}
  await sleep(1800);observations.material=await ev('materialObserver.disconnect();materialChanges')
  await check('连续进出不反复创建和销毁折射层',observations.material.added===0&&observations.material.removed===0,observations.material)
  await shot('persistent-jelly')
  await ev(`(()=>{const host=document.createElement('div');host.id='glass-cohort-probe';host.style.cssText='position:fixed;left:400px;top:150px;z-index:120;display:flex;flex-direction:column;gap:5px';for(let i=0;i<12;i++){const e=document.createElement('button');e.textContent='本地材质 '+i;e.dataset.cohortProbe='true';e.style.cssText='width:'+(140+i*7)+'px;height:'+(25+i%3)+'px';host.append(e)}document.body.append(host);window.cohortProbeFrames=[];const start=performance.now();const sample=()=>{const es=[...host.children];window.cohortProbeFrames.push({at:performance.now()-start,ready:es.filter(e=>e.style.getPropertyValue('--liquid-refraction').includes('url(')).length,base:es.filter(e=>{const a=getComputedStyle(e,'::after');return a.display!=='none'&&Number(a.opacity)>.99}).length});if(performance.now()-start<2000)requestAnimationFrame(sample)};requestAnimationFrame(sample)})()`)
  await sleep(2200)
  observations.initialList=await ev('window.cohortProbeFrames')
  await check('新列表第一帧已有一致透明玻璃底板',observations.initialList.length>5&&observations.initialList.every(f=>f.base===12))
  await check('同批可见选项折射同时提交，不自上向下逐行启用',observations.initialList.at(-1)?.ready===12&&observations.initialList.every(f=>f.ready===0||f.ready===12),{readyCounts:[...new Set(observations.initialList.map(f=>f.ready))]})
  await ev(`(()=>{const e=document.querySelector('#glass-cohort-probe button');e.style.position='absolute';window.cohortAbsolute=e})()`)
  await sleep(150)
  await check('提前静态底板不覆盖绝对定位',await ev(`getComputedStyle(window.cohortAbsolute).position==='absolute'`))
  await ev(`document.querySelector('#glass-cohort-probe').remove()`);await sleep(180)
  await ev(`(()=>{window.glassOriginalDecode=HTMLImageElement.prototype.decode;let first=true;HTMLImageElement.prototype.decode=function(){if(first){first=false;return new Promise((resolve,reject)=>{window.glassRejectDecode=()=>reject(new Error('LOCAL_DECODE_REJECTION'))})}return window.glassOriginalDecode.call(this)};const h=document.createElement('div');h.id='glass-pending-cohort';h.style.cssText='position:fixed;left:800px;top:180px;z-index:120';for(let i=0;i<3;i++){const b=document.createElement('button');b.textContent='隔离解码 '+i;b.style.cssText='display:block;width:'+(333+i*7)+'px;height:29px';h.append(b)}document.body.append(h)})()`)
  await wait(`typeof window.glassRejectDecode==='function'`)
  await ev(`(()=>{const h=document.createElement('div');h.id='glass-independent-cohort';h.style.cssText='position:fixed;left:800px;top:380px;z-index:120';for(let i=0;i<3;i++){const b=document.createElement('button');b.textContent='独立批次 '+i;b.style.cssText='display:block;width:'+(377+i*7)+'px;height:31px';h.append(b)}document.body.append(h)})()`)
  await wait(`[...document.querySelectorAll('#glass-independent-cohort button')].every(e=>e.style.getPropertyValue('--liquid-refraction').includes('url('))`)
  await check('后来可见批次不被未完成批次阻塞',await ev(`[...document.querySelectorAll('#glass-pending-cohort button')].every(e=>!e.style.getPropertyValue('--liquid-refraction'))`))
  await ev(`window.glassRejectDecode();HTMLImageElement.prototype.decode=window.glassOriginalDecode;void 0`)
  await wait(`[...document.querySelectorAll('#glass-pending-cohort button')].filter(e=>e.style.getPropertyValue('--liquid-refraction').includes('url(')).length===2`)
  await check('单贴图失败不阻塞同批其它项且保留静态底板',await ev(`[...document.querySelectorAll('#glass-pending-cohort button')].every(e=>getComputedStyle(e,'::after').opacity==='1')`))
  await ev(`document.querySelector('#glass-pending-cohort').remove();document.querySelector('#glass-independent-cohort').remove()`)
  await ev(`(()=>{window.preIoReduced=document.documentElement.dataset.reducedEffects;const e=document.createElement('button');e.id='pre-io-glass-probe';e.textContent='LOCAL_PRE_IO';document.body.append(e);queueMicrotask(()=>{document.documentElement.dataset.reducedEffects='true'})})()`)
  await sleep(120)
  await check('首次可见通知前进入减动也清除预启用底板标记',await ev(`!document.querySelector('[data-liquid-option-glass]')&&!document.querySelector('#pre-io-glass-probe').style.getPropertyValue('--liquid-refraction')`))
  await ev(`document.querySelector('#pre-io-glass-probe').remove();document.documentElement.dataset.reducedEffects=window.preIoReduced;void 0`)
  await check('全程无业务写入、漏网请求或运行异常',`appearanceFixture.unexpected.length===0&&${blocked.length}===0&&${errors.length}===0`)
} catch(e){checks.push({name:'fatal',passed:false,error:e.stack});console.error(e.stack)} finally {
  await writeFile(join(OUT,'summary.json'),JSON.stringify({checks,observations,blocked,errors},null,2))
  if(injection)await send('Page.removeScriptToEvaluateOnNewDocument',{identifier:injection}).catch(()=>{})
  ws.close();await fetch(CDP+'/json/close/'+target.id).catch(()=>{})
}
console.log(checks.filter(c=>c.passed).length+'/'+checks.length+' steady-glass checks passed');if(checks.some(c=>!c.passed))process.exitCode=1
