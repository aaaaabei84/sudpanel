import { requiredUiUrl } from './isolated-ui.mjs'
// Transparent checkbox and blue marks; selected edges share the jelly material. All APIs synthetic.
import { pixels } from './png-pixels.mjs'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const HERE = dirname(fileURLToPath(import.meta.url)), APP = requiredUiUrl('SP_APP_URL'), CDP = requiredUiUrl('SP_CDP'), OUT = process.env.SP_OUTPUT_DIR
for (const raw of [APP, CDP]) { const u = new URL(raw); if (u.hostname !== '127.0.0.1' || u.protocol !== 'http:' || ['18790', '9222', '9223'].includes(u.port)) throw Error('需要独立本机端口') }
await mkdir(OUT, { recursive: true })
const target = await (await fetch(CDP + '/json/new?about:blank', { method: 'PUT' })).json(), ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
let sequence = 0, injection
const pending = new Map(), checks = [], errors = [], blocked = [], observations = {}
// 大图夹具直接由Node回包，避免截图等待图片、图片回包又等待页面求值。
const imageResponses=process.env.SP_SELECTION_IMAGE_RESPONSES?JSON.parse(await readFile(process.env.SP_SELECTION_IMAGE_RESPONSES,'utf8')):{}
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error('CDP deadline ' + method)) }, method==='Page.captureScreenshot'?45000:15000)
  pending.set(id, m => { clearTimeout(timer); m.error ? reject(Error(JSON.stringify(m.error))) : resolve(m.result) }); ws.send(JSON.stringify({ id, method, params }))
})
const ev = async expression => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails)); return r.result.value }
ws.addEventListener('message', event => {
  const m = JSON.parse(event.data); pending.get(m.id)?.(m); pending.delete(m.id)
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text)
  if (m.method === 'Fetch.requestPaused') {
    const { requestId, request } = m.params, u = new URL(request.url)
    if (u.origin === new URL(APP).origin && u.pathname === '/api/appearance/background') {
      void (async () => { const hash=u.searchParams.get('sha256');const r = imageResponses[hash]??await ev(`appearanceFixture.imageResponse(${JSON.stringify(hash)})`); await send('Fetch.fulfillRequest', { requestId, responseCode: r.status, responseHeaders: [{ name: 'Content-Type', value: r.contentType }], body: r.base64 }) })().catch(e => errors.push(e.message)); return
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
const shot = async name => {
 const started=Date.now(),privateVisual=!!process.env.SP_SELECTION_VISUAL
 const r=await send('Page.captureScreenshot',{format:privateVisual?'jpeg':'png',...(privateVisual?{quality:85}:{}),captureBeyondViewport:false})
 const b=Buffer.from(r.data,'base64');await writeFile(join(OUT,name+(privateVisual?'.jpg':'.png')),b)
 ;(observations.shotDurations??=[]).push({name,ms:Date.now()-started,format:privateVisual?'jpeg':'png'})
 if(!privateVisual)return pixels(b)
 if(!name.startsWith('walk-'))return null
 // 全页大PNG可能断开CDP连接；蓝勾判据仍使用相同区域的无损PNG像素。
 const clip=await ev(`(()=>{const r=document.querySelector('[data-testid=walk-point-1] [role=checkbox]').getBoundingClientRect();return{x:Math.floor(r.x)-2,y:Math.floor(r.y)-2,width:24,height:24,scale:1}})()`)
 const exact=await send('Page.captureScreenshot',{format:'png',clip,captureBeyondViewport:false}),bytes=Buffer.from(exact.data,'base64')
 await writeFile(join(OUT,name+'-mark.png'),bytes)
 return {...pixels(bytes),originX:clip.x,originY:clip.y}
}
const clickText = async text => ev(`[...document.querySelectorAll('button')].find(e=>e.getClientRects().length&&e.textContent.trim()===${JSON.stringify(text)}).click()`)
const changeRange = async (label,value) => ev(`(()=>{const e=document.querySelector('input[aria-label="${label}"]');if(!e)return false;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(String(value))});e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)
const record = expression => ev(`window.__recording=new Promise(resolve=>{const rows=[],start=performance.now();const tick=now=>{rows.push((${expression}));if(now-start<600)requestAnimationFrame(tick);else resolve(rows)};requestAnimationFrame(tick)});true`)
const reload = async () => { const token = await ev("appearanceFixture.loadToken"); await send("Page.reload"); await wait(`window.appearanceFixture?.loadToken&&appearanceFixture.loadToken!==${JSON.stringify(token)}`) }
const inspect = expression => ev(`(()=>{const e=${expression},face=e.querySelector('[data-slot=checkbox-face]')||e,s=getComputedStyle(face),r=e.getBoundingClientRect(),svg=e.querySelector('[data-slot=checkbox-indicator] svg,[data-slot=select-indicator] svg,svg'),mark=svg?getComputedStyle(svg).stroke:getComputedStyle(e,'::before').backgroundColor;const rgb=color=>{const c=document.createElement('canvas');c.width=c.height=1;const x=c.getContext('2d');x.fillStyle=color;x.fillRect(0,0,1,1);return [...x.getImageData(0,0,1,1).data]};return{state:e.getAttribute('aria-checked'),dataState:e.dataset.state,bg:rgb(s.backgroundColor),rootBg:rgb(getComputedStyle(e).backgroundColor),markColor:rgb(mark),width:r.width,height:r.height,outline:getComputedStyle(e).outlineStyle,outlineWidth:parseFloat(getComputedStyle(e).outlineWidth),glyph:!!svg,material:e.dataset.liquidOptionGlass,glassDisplay:getComputedStyle(e,'::after').display,markOpacity:svg?getComputedStyle(svg).opacity:getComputedStyle(e,'::before').opacity}})()`)
const blue = c => c[2]>220&&c[2]-c[0]>130&&c[2]-c[1]>65
const markPixels = (picture,rect) => {let n=0;for(let y=Math.floor((rect.y+2-(picture.originY??0))*2);y<Math.ceil((rect.y+rect.height-2-(picture.originY??0))*2);y++)for(let x=Math.floor((rect.x+2-(picture.originX??0))*2);x<Math.ceil((rect.x+rect.width-2-(picture.originX??0))*2);x++){const i=(y*picture.width+x)*picture.channels;if(blue([...picture.data.slice(i,i+3)]))n++}return n}
try {
 await send('Page.enable');await send('Runtime.enable');await send('Page.bringToFront');await send('Network.enable');await send('Network.setCacheDisabled',{cacheDisabled:true});await send('Emulation.setFocusEmulationEnabled',{enabled:true});await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:2,mobile:false});await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]})
 const fixture=await readFile(join(HERE,'flicker-fixture.js'),'utf8')
 const visual=process.env.SP_SELECTION_VISUAL?await readFile(process.env.SP_SELECTION_VISUAL,'utf8'):''
 const extra=String.raw`(()=>{const base=window.fetch;if(!localStorage.getItem('sudpanel.walkthrough.selection.v1'))localStorage.setItem('sudpanel.walkthrough.selection.v1','[1,2]');window.fetch=async(input,init)=>{const u=new URL(typeof input==='string'?input:input.url,location.href),p=u.pathname,m=init?.method||'GET';const reply=x=>new Response(JSON.stringify(x),{headers:{'Content-Type':'application/json'}});if(m==='GET'&&p==='/api/walkthrough/points')return reply(Array.from({length:8},(_,i)=>({id:i+1,direction:i%2?'MGTOAPP':'APPTOMG',stateName:'mock_state_'+i,description:'测试点 '+(i+1),enabled:true})));if(m==='GET'&&['/api/walkthrough/configs','/api/walkthrough/runs','/api/logcat/keywords'].includes(p))return reply([]);return base(input,init)}})()`
 injection=(await send('Page.addScriptToEvaluateOnNewDocument',{source:fixture+'\n;'+visual+'\n;'+extra})).identifier
 await send('Page.navigate',{url:APP+'#/verify'});await wait(`window.appearanceFixture?.synthetic&&document.querySelector('[data-testid=walk-point-1]')`);await ev('appearanceFixture.seedVisualImage()');await reload();await wait(`document.documentElement.dataset.customBackground==='true'&&document.querySelector('[data-testid=walk-point-1]')`)
 const cb=`document.querySelector('[data-testid=walk-point-1] [role=checkbox]')`
 for(const mode of ['dark','light'])for(const controlOpacity of [0,100]){
  await ev(`appearanceFixture.external({mode:${JSON.stringify(mode)},controlOpacity:${controlOpacity}})`);await reload();await wait(`document.querySelector('[data-testid=walk-point-1]')&&document.documentElement.style.getPropertyValue('--control-opacity')===String(${controlOpacity}/100)`);await ev(`document.querySelector('[data-testid=walk-point-1]').scrollIntoView({block:'center'})`);await sleep(500)
  const selected=await inspect(cb),plain=await inspect(`document.querySelector('[data-testid=walk-point-3] [role=checkbox]')`);observations[mode+controlOpacity]={selected,plain}
  await check(mode+' '+controlOpacity+' 透明框中显示蓝色对勾',selected.state==='true'&&selected.bg[3]===0&&selected.rootBg[3]===0&&blue(selected.markColor)&&selected.glyph,selected)
  await check(mode+' '+controlOpacity+' 未选保持透明且两态均为18px',plain.state==='false'&&plain.bg[3]===0&&plain.rootBg[3]===0&&Math.abs(plain.width-18)<.1&&Math.abs(selected.width-18)<.1&&Math.abs(plain.height-selected.height)<.1,plain)
  await check(mode+' '+controlOpacity+' 走查选中行保留静态蓝边并退出玻璃材质',`(()=>{const e=document.querySelector('[data-testid=walk-point-1]'),s=getComputedStyle(e),p=getComputedStyle(e,'::after');return e.dataset.selected==='true'&&!!e.closest('[data-liquid-effects="off"]')&&s.boxShadow!=='none'&&p.display==='none'&&!e.dataset.liquidOptionGlass&&s.getPropertyValue('--liquid-refraction').trim()==='none'})()`)
  const image=await shot('walk-'+mode+'-'+controlOpacity),box=await ev(`(()=>{const r=${cb}.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height}})()`);const count=markPixels(image,box);await check(mode+' '+controlOpacity+' 实际截图可见蓝色勾号像素',count>=8,{count})
 }
 await record(`(()=>{const e=document.querySelector('[data-testid=walk-point-1]'),r=e.getBoundingClientRect(),c=e.querySelector('[role=checkbox]').getBoundingClientRect();return{y:r.y,relative:c.y-r.y,edge:getComputedStyle(e,'::after').transform,outline:getComputedStyle(e).outlineStyle==='none'?0:parseFloat(getComputedStyle(e).outlineWidth)}})()`)
 await clickAt(await point(cb));const clickMotion=await ev('__recording');observations.clickMotion=clickMotion;await check('点击选择框时走查选项保持静止',new Set(clickMotion.map(x=>x.edge)).size===1&&Math.max(...clickMotion.map(x=>x.y))-Math.min(...clickMotion.map(x=>x.y))<.1,clickMotion);await check('蓝色勾号载体相对整行位置保持稳定',Math.max(...clickMotion.map(x=>x.relative))-Math.min(...clickMotion.map(x=>x.relative))<.1)
 await wait(`${cb}.getAttribute('aria-checked')==='false'`);await check('鼠标单击只切换一次并同步移出顺序',`![...document.querySelector('[data-testid=walk-order]').children].filter(e=>!e.hasAttribute('data-list-ghost')).some(e=>e.textContent.includes('测试点 1'))`)
 await ev(`${cb}.focus()`);await record(`(()=>{const e=document.querySelector('[data-testid=walk-point-1]'),r=e.getBoundingClientRect();return{y:r.y,edge:getComputedStyle(e,'::after').transform}})()`);await key(' ',32);const keyMotion=await ev('__recording');observations.keyMotion=keyMotion;await check('空格勾选保持静止',new Set(keyMotion.map(x=>x.edge)).size===1&&Math.max(...keyMotion.map(x=>x.y))-Math.min(...keyMotion.map(x=>x.y))<.1);await wait(`${cb}.getAttribute('aria-checked')==='true'`);await check('空格切换并有清晰键盘焦点',`getComputedStyle(${cb}).outlineStyle==='solid'&&document.querySelector('[data-testid=walk-order]').textContent.includes('测试点 1')`)
 await ev(`${cb}.disabled=true`);await key(' ',32);await clickAt(await point(cb));await check('禁用项保留选中状态且不响应',`${cb}.getAttribute('aria-checked')==='true'`);await ev(`${cb}.disabled=false`)
 await ev(`location.hash='#/apitest'`);await wait(`document.querySelector('[aria-label="用例管理"]')`);await ev(`document.querySelector('[aria-label="用例管理"]').click()`);await wait(`document.querySelector('[data-testid=case-pick-1]')`);await ev(`document.querySelector('[data-testid=case-pick-1]').click()`);await sleep(300)
 const mixed=`document.querySelector('[role=checkbox][aria-checked=mixed]')`;await wait(mixed)
 observations.mixed=await inspect(mixed);await check('批量半选蓝色减号不误显示对勾',`(()=>{const e=${mixed},minus=e.querySelector('.lucide-minus'),tick=e.querySelector('.lucide-check');return !!minus&&getComputedStyle(minus).display!=='none'&&(!tick||getComputedStyle(tick).display==='none')})()`);await check('半选同样透明并保持蓝色',observations.mixed.bg[3]===0&&blue(observations.mixed.markColor))
 await check('接口用例行同步选中提示',`document.querySelector('[data-testid=case-pick-1]').closest('[data-liquid-option=case-row]').dataset.selected==='true'`)
 await shot('cases-mixed');await key('Escape',27);await wait(`!document.querySelector('[data-slot=dialog-content]')`)
 await ev(`document.querySelector('[data-testid=quick-open]').querySelector('button,[role=button]').click()`);await wait(`document.querySelector('[role=tablist]')`);await clickText('请求头');await wait(`document.querySelector('[data-testid=header-rows-editor]')`);await clickText('切换请求头表格');await clickText('添加请求头行');await wait(`document.querySelector('input[aria-label="启用请求头行 1"]')`)
 const native=`document.querySelector('input[aria-label="启用请求头行 1"]')`;await sleep(500);observations.native=await inspect(native);await check('原生请求头透明且蓝勾采用同一果冻材质',observations.native.bg[3]===0&&blue(observations.native.markColor)&&Math.abs(observations.native.width-18)<.1&&observations.native.material==='true'&&observations.native.markOpacity==='1',observations.native)
 await clickAt(await point(native));await check('原生请求头开关保留真实编辑行为',`${native}.checked===false`);await ev(`${native}.focus()`);await key(' ',32);await check('原生空格可切换且显示焦点',`${native}.checked&&getComputedStyle(${native}).outlineStyle==='solid'`)
 await shot('header-selection');await key('Escape',27);await wait(`!document.querySelector('[data-slot=dialog-content]')`)
 await ev(`location.hash='#/logcat'`);await wait(`document.querySelector('button[data-log-level]')`)
 const level=`document.querySelector('button[data-log-level]')`;await ev(`${level}.scrollIntoView({block:'center'});if(${level}.getAttribute('aria-pressed')!=='true')${level}.click()`);await sleep(500)
 observations.level=await inspect(level+`.querySelector('[data-slot=selection-indicator]')`);await check('日志级别透明且只用蓝勾和弹性细边提示',observations.level.bg[3]===0&&blue(observations.level.markColor)&&await ev(`getComputedStyle(${level}).backgroundColor==='rgba(0, 0, 0, 0)'&&(getComputedStyle(${level}).outlineStyle==='none'||parseFloat(getComputedStyle(${level}).outlineWidth)===0)`));await clickAt(await point(level));await check('日志级别取消选择同步图标状态',`${level}.getAttribute('aria-pressed')==='false'&&!${level}.querySelector('.lucide-check')`);await shot('log-levels')
 await ev(`document.querySelector('button[aria-label="外观设置"]').click()`);await wait(`document.querySelector('[data-testid=appearance-dialog]')`);await sleep(500);await check('外观模式及预设保留透明和选择语义',`document.querySelectorAll('[data-testid=appearance-dialog] button[aria-pressed=true]').length>=1&&[...document.querySelectorAll('[data-testid=appearance-dialog] button[aria-pressed=true]')].every(e=>getComputedStyle(e).backgroundColor==='rgba(0, 0, 0, 0)'&&(getComputedStyle(e).outlineStyle==='none'||parseFloat(getComputedStyle(e).outlineWidth)===0))`);await clickText('取消');await wait(`!document.querySelector('[data-slot=dialog-content]')`)
 // Native controls use the same platform CSS; include otherwise rare mixed/radio/fieldset states.
 await ev(`(()=>{const f=document.createElement('fieldset');f.id='selection-native-probe';f.style='position:fixed;top:10px;right:10px;z-index:99999;display:flex;gap:16px;padding:12px;background:var(--background)';f.innerHTML='<input type="checkbox" aria-label="probe mixed"><input type="radio" name="probe" aria-label="probe radio A"><input type="radio" name="probe" aria-label="probe radio B">';document.body.append(f);f.firstElementChild.indeterminate=true})()`)
 await clickAt(await point(`document.querySelector('[aria-label="probe radio A"]')`));await clickAt(await point(`document.querySelector('[aria-label="probe radio B"]')`));await check('原生单选互斥且以圆点区分',`!document.querySelector('[aria-label="probe radio A"]').checked&&document.querySelector('[aria-label="probe radio B"]').checked&&getComputedStyle(document.querySelector('[aria-label="probe radio B"]'),'::before').borderRadius==='50%'`)
 await ev(`document.querySelector('#selection-native-probe').disabled=true`);await clickAt(await point(`document.querySelector('[aria-label="probe radio A"]')`));await check('fieldset禁用保留单选及半选状态',`document.querySelector('[aria-label="probe radio B"]').checked&&document.querySelector('[aria-label="probe mixed"]').indeterminate`)
 await send('Emulation.setEmulatedMedia',{features:[{name:'forced-colors',value:'active'}]});await check('强制对比模式保持可见状态边界',`getComputedStyle(document.querySelector('[aria-label="probe radio B"]')).borderTopStyle!=='none'`);await send('Emulation.setEmulatedMedia',{features:[]});await ev(`document.querySelector('#selection-native-probe').remove()`)
 await ev(`document.documentElement.dataset.reducedEffects='true'`);await ev(`location.hash='#/verify'`);await wait(`document.querySelector('[data-testid=walk-point-1]')`);const reduced=await inspect(cb);await check('减少特效时透明框和蓝勾保留',reduced.bg[3]===0&&blue(reduced.markColor)&&reduced.glyph)
 await check('全程没有漏网请求或浏览器异常',`appearanceFixture.unexpected.length===0&&${blocked.length}===0&&${errors.length}===0`)
}catch(e){checks.push({name:'fatal',passed:false,error:e.stack});console.error(e.stack);observations.failure=await ev('({body:document.body.innerText,unexpected:appearanceFixture.unexpected})').catch(()=>null);await shot('failure').catch(()=>{})}finally{
 await writeFile(join(OUT,'summary.json'),JSON.stringify({checks,observations,blocked,errors},null,2));if(injection)await send('Page.removeScriptToEvaluateOnNewDocument',{identifier:injection}).catch(()=>{});ws.close();await fetch(CDP+'/json/close/'+target.id).catch(()=>{})
}
console.log(checks.filter(c=>c.passed).length+'/'+checks.length+' selection clarity checks passed');if(checks.some(c=>!c.passed))process.exitCode=1
