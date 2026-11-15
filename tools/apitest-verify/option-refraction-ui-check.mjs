import { requiredUiUrl } from './isolated-ui.mjs'
// Small-option lens regression. Real rendered pixels over synthetic wallpaper; no backend or ADB.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pixels } from './png-pixels.mjs'
import { createRequire } from 'node:module'
const HERE = dirname(fileURLToPath(import.meta.url))
const APP = requiredUiUrl('SP_APP_URL'), CDP = requiredUiUrl('SP_CDP'), OUT = process.env.SP_OUTPUT_DIR
for (const raw of [APP, CDP]) {
  const u = new URL(raw)
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || !u.port || ['18790','9222','9223'].includes(u.port)) throw Error('必须使用独立本机端口')
}
await mkdir(OUT, { recursive: true })
const target = await (await fetch(CDP + '/json/new?about:blank', { method: 'PUT' })).json()
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
let sequence = 0, injection
const pending = new Map(), checks = [], errors = [], blocked = [], observations = {}
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error('CDP deadline ' + method)) }, method==='Page.captureScreenshot'?45000:15000)
  pending.set(id, m => { clearTimeout(timer); m.error ? reject(Error(JSON.stringify(m.error))) : resolve(m.result) })
  ws.send(JSON.stringify({ id, method, params }))
})
const ev = async expression => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails))
  return r.result.value
}
ws.addEventListener('message', event => {
  const m = JSON.parse(event.data); pending.get(m.id)?.(m); pending.delete(m.id)
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text)
  if (m.method === 'Fetch.requestPaused') {
    const { requestId, request } = m.params, u = new URL(request.url)
    if (u.origin === new URL(APP).origin && u.pathname === '/api/appearance/background' && request.method === 'GET') {
      void (async () => {
        const r = await ev(`appearanceFixture.imageResponse(${JSON.stringify(u.searchParams.get('sha256'))})`)
        await send('Fetch.fulfillRequest', { requestId, responseCode: r.status, responseHeaders: [{ name:'Content-Type',value:r.contentType }], body:r.base64 })
      })().catch(e => errors.push(e.message)); return
    }
    const safe = u.origin === new URL(APP).origin && !u.pathname.startsWith('/api/')
    if (!safe) blocked.push(u.origin + u.pathname)
    void send(safe ? 'Fetch.continueRequest' : 'Fetch.failRequest', safe ? { requestId } : { requestId, errorReason:'BlockedByClient' }).catch(e => errors.push(e.message))
  }
})
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const wait = async expression => { const deadline = Date.now()+15000; while(Date.now()<deadline){try{if(await ev(`Boolean(${expression})`))return}catch(e){if(!/context|navigat/i.test(e.message))throw e}await sleep(60)}throw Error('UI deadline '+expression) }
const check = async (name, expression, detail) => {
  const passed = typeof expression === 'string' ? !!await ev(expression) : !!expression
  checks.push({name,passed,...(detail===undefined?{}:{detail})}); console.log((passed?'PASS ':'FAIL ')+name)
}
// Chrome screenshots are non-interlaced RGB/RGBA PNGs. Decode actual pixels, not DOM visibility.
async function shot(name){const r=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});const png=Buffer.from(r.data,'base64');await writeFile(join(OUT,name+'.png'),png);return pixels(png)}
function difference(a,b,box){let sum=0,count=0,changed=0;const sx=a.width/1440,sy=a.height/1000;for(let y=Math.ceil(box.y*sy);y<Math.floor((box.y+box.h)*sy);y++)for(let x=Math.ceil(box.x*sx);x<Math.floor((box.x+box.w)*sx);x++){let delta=0;for(let c=0;c<3;c++)delta+=Math.abs(a.data[(y*a.width+x)*a.channels+c]-b.data[(y*b.width+x)*b.channels+c]);delta/=3;sum+=delta;count++;if(delta>5)changed++}return{mean:sum/count,changed:changed/count,pixels:count}}
const rect = selector => ev(`(()=>{const e=${selector},r=e.getBoundingClientRect();return{x:r.x,y:r.y,w:r.width,h:r.height}})()`)
const move = async r => {
  await send('Page.bringToFront');await send('Emulation.setFocusEmulationEnabled',{enabled:true})
  const actual=await ev(`(()=>{const r=__lensOption.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return{x,y,hit:document.elementFromPoint(x,y)?.closest('[data-liquid-option],[data-slot="sidebar-menu-button"],button')===__lensOption}})()`)
  if(!actual.hit)throw Error('真实指针目标被覆盖或已移动 '+JSON.stringify(actual))
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:actual.x,y:actual.y})
  await wait(`document.querySelector('[data-liquid-option-active]')`)
  // 样式连续三帧不变也可能只是整像素取整平台期；先等真实运动清理和CSS过渡结束。
  await wait(`(()=>{const e=window.__lensOption;return e?.isConnected&&!e.hasAttribute('data-liquid-option-motion')&&e.getAnimations({subtree:true}).every(a=>a.playState!=='running')})()`)
  // 再观察连续三帧，避免在末次取景写入之前截图。
  await ev(`new Promise((resolve,reject)=>{
    const e=window.__lensOption;let revision=0,last=-1,stable=0,frame;
    const observer=new MutationObserver(()=>revision++);observer.observe(e,{attributes:true,attributeFilter:['style']});
    const finish=error=>{clearTimeout(timer);cancelAnimationFrame(frame);observer.disconnect();error?reject(Error(error)):resolve(true)};
    const timer=setTimeout(()=>finish('option did not settle'),14000);
    const tick=()=>{stable=revision===last?stable+1:0;last=revision;if(stable>=3)finish();else frame=requestAnimationFrame(tick)};
    frame=requestAnimationFrame(tick);
  })`)
}
// 按真实清理事件等待；截图/虚拟浏览器调度不能用固定600ms代替弹簧已经收敛。
const away = async()=>{
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:1435,y:4})
  await wait(`!document.querySelector('[data-liquid-option-motion]')`)
  // 回弹停止后底板仍在；只让指针高光退出。
  await wait(`!window.__lensOption||parseFloat(getComputedStyle(__lensOption,'::before').opacity)<.01`)
}
async function lens(name,selector){
  await away();const r=await rect(selector),before=await ev(`(()=>{const e=${selector};window.__lensOption=e;const t=[...e.querySelectorAll('span')].find(n=>n.textContent.trim().length>3)||e;window.__lensText=t;const b=t.getBoundingClientRect();return{x:b.x,y:b.y,w:b.width,h:b.height}})()`)
  await move(r);await away()
  // 常态透镜才是本次像素对照对象；先退完高光，保证两帧只改变折射强度。
  const normal=await shot(name+'-refraction');observations[name+'Map']=await ev(`(async()=>{const e=__lensOption,f=document.querySelector(e.style.getPropertyValue('--liquid-refraction').match(/#[^\"]+/)[0]),im=f.querySelector('feImage'),i=new Image();i.src=im.getAttribute('href');await i.decode();const c=document.createElement('canvas');c.width=i.naturalWidth;c.height=i.naturalHeight;const x=c.getContext('2d');x.drawImage(i,0,0);return{filter:f.outerHTML.replace(/data:image[^\"]+/,'data:omitted'),center:[...x.getImageData(Math.floor(c.width*.85),Math.floor(c.height/2),1,1).data],after:{height:getComputedStyle(e,'::after').height,width:getComputedStyle(e,'::after').width,transform:getComputedStyle(e,'::after').transform}}})()`)
  await check(name+' 从原图取材且没有深色混色',`__lensOption.dataset.liquidOptionWallpaper==='true'&&getComputedStyle(__lensOption).backgroundColor==='rgba(0, 0, 0, 0)'`)
  await check(name+' 文字和命中区域静止',`(()=>{const e=__lensOption,t=__lensText,b=t.getBoundingClientRect(),r=e.getBoundingClientRect();return getComputedStyle(e).transform==='none'&&getComputedStyle(e).scale==='none'&&Math.abs(r.x-${r.x})<.05&&Math.abs(r.y-${r.y})<.05&&Math.abs(b.x-${before.x})<.05&&Math.abs(b.y-${before.y})<.05&&Math.abs(b.width-${before.w})<.05})()`)
  await ev(`window.__lensBend=document.querySelector(__lensOption.style.getPropertyValue('--liquid-refraction').match(/#[^\"]+/)[0]+' feDisplacementMap');window.__lensScale=__lensBend.getAttribute('scale');__lensBend.setAttribute('scale','0.000001')`)
  const flat=await shot(name+'-identity'),middle={x:r.x+r.w*(name==='navigation'?.8:.5),y:r.y+r.h*.48,w:r.w*(name==='navigation'?.1:.2),h:3},band={x:r.x+r.w*.28,y:r.y+3,w:r.w*.38,h:6}
  const edge=difference(normal,flat,band),center=difference(normal,flat,middle)
  observations[name]={r,edge,center,filter:await ev(`__lensBend.outerHTML+' '+getComputedStyle(__lensBend).colorInterpolationFilters+' '+getComputedStyle(__lensOption,'::after').cssText`) }
  await check(name+' 边带确实改变背景像素',edge.mean>3&&edge.changed>.1,edge)
  await check(name+' 中心不随折射扭曲',center.mean<2,center)
  await ev(`__lensBend.setAttribute('scale',__lensScale);(()=>{const ref=document.createElement('div');ref.id='lens-reference';Object.assign(ref.style,{position:'fixed',inset:'0',zIndex:'2147483647',pointerEvents:'none',backgroundImage:getComputedStyle(document.body).backgroundImage,backgroundSize:'cover',backgroundPosition:'center',backgroundColor:getComputedStyle(document.body).backgroundColor});document.body.append(ref)})()`)
  const reference=await shot(name+'-wallpaper-reference');await ev(`document.getElementById('lens-reference').remove()`)
  const clear=difference(flat,reference,middle);observations[name].clear=clear
  await check(name+' 中心保持原壁纸颜色与清晰度',clear.mean<12,clear)
  await away();await check(name+' 移出后保持形状和折射，回弹与高光已停止',`!__lensOption.dataset.liquidOptionMotion&&__lensOption.dataset.liquidOptionWallpaper==='true'&&getComputedStyle(__lensOption,'::after').display!=='none'&&getComputedStyle(__lensOption,'::after').opacity==='1'&&parseFloat(getComputedStyle(__lensOption,'::before').opacity)<.01&&!!__lensOption.style.getPropertyValue('--option-image-position')`)
}
try{
 await import('./png-pixels-check.mjs')
 const require = createRequire(new URL('../../frontend/package.json', import.meta.url))
 const ts = require('typescript'), source = await readFile(join(HERE,'../../frontend/src/lib/smooth-refraction.ts'),'utf8')
 const module = await import('data:text/javascript;base64,' + Buffer.from(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText).toString('base64'))
 for (const [w,h,r] of [[239,36,20],[793,65,12],[1000,400,24]]) {
   const options={bandPx:Math.min(12,h*.25)}, a=module.buildSmoothRefractionPixels(w,h,r,options), b=module.buildSmoothRefractionPixels(w,h,r,{...options,edgeMask:true})
   await check(`边带遮罩不改R/G或默认图 ${w}x${h}`,a.pixels.every((n,i)=>i%4===2?n===128:n===b.pixels[i]))
   const center=(Math.floor(b.height/2)*b.width+Math.floor(b.width/2))*4
   await check(`边带遮罩中心为零且边缘非空 ${w}x${h}`,b.pixels[center+2]===0&&b.pixels.some((n,i)=>i%4===2&&n>200))
 }
 await send('Page.enable');await send('Page.bringToFront');await send('Runtime.enable');await send('Network.enable');await send('Network.setCacheDisabled',{cacheDisabled:true});await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:2,mobile:false});await send('Emulation.setFocusEmulationEnabled',{enabled:true});await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]})
 let fixture=await readFile(join(HERE,'flicker-fixture.js'),'utf8')
 fixture=fixture.replace('const png=c.toDataURL',`for(let j=0;j<400;j+=16)for(let i=0;i<640;i+=16){x.fillStyle=(i/16+j/16)%2?'#f1d477':'#247b91';x.fillRect(i,j,7,7)}const png=c.toDataURL`)
 injection=(await send('Page.addScriptToEvaluateOnNewDocument',{source:fixture})).identifier
 await send('Page.navigate',{url:APP+'#/apitest'});await wait(`window.appearanceFixture?.synthetic&&document.querySelector('[aria-label="用例管理"]')`);await ev(`appearanceFixture.seedVisualImage()`);await send('Page.reload');await wait(`document.documentElement?.dataset.customBackground==='true'&&document.querySelector('[aria-label="用例管理"]')`);await sleep(450)
 await lens('navigation',`[...document.querySelectorAll('[data-slot="sidebar-menu-button"]')].find(e=>e.textContent.includes('实时性能'))`)
 await ev(`document.querySelector('[aria-label="用例管理"]').click()`);await wait(`document.querySelector('[data-liquid-option="case-row"]')`);await ev(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);await wait(`document.querySelector('[data-slot="dialog-content"]').getAnimations().every(a=>a.playState!=='running')`)
 await lens('nested-case',`document.querySelector('[data-liquid-option="case-row"]')`)
 const r=await rect(`document.querySelector('[data-liquid-option="case-row"]')`);await move(r)
 await check('悬停稳定时没有持续改写壁纸坐标',`new Promise(resolve=>{let count=0;const e=__lensOption,o=new MutationObserver(()=>count++);o.observe(e,{attributes:true,attributeFilter:['style']});setTimeout(()=>{o.disconnect();resolve(count===0)},350)})`)
 await ev(`window.__originalWallpaper=document.documentElement.style.getPropertyValue('--page-background-image');document.documentElement.style.setProperty('--page-background-image','none')`);await sleep(80)
 await check('移除背景立即撤原图，保留透明backdrop降级',`!__lensOption.dataset.liquidOptionWallpaper&&getComputedStyle(__lensOption,'::after').backdropFilter!=='none'`)
 await ev(`document.documentElement.style.setProperty('--page-background-image',__originalWallpaper)`);await wait(`__lensOption.dataset.liquidOptionWallpaper==='true'`)
 await check('恢复背景不需再移动鼠标',`__lensOption.dataset.liquidOptionActive==='true'`)
 // 先把真实指针移到滚轮坐标；wheel事件本身不保证派发pointermove，后续两次滚动不再移动指针。
 await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:r.x+r.w*.7,y:r.y+r.h/2});await wait(`__lensOption.dataset.liquidOptionActive==='true'&&!__lensOption.dataset.liquidOptionMotion`)
 await ev(`(()=>{let e=__lensOption.parentElement;while(e&&!(e.scrollHeight>e.clientHeight+2&&/auto|scroll/.test(getComputedStyle(e).overflowY)))e=e.parentElement;if(!e)throw Error('missing scroll viewport');window.__lensScroll=e})()`)
 const wheel=async delta=>{
  await ev(`window.__lensScrollDone=new Promise((resolve,reject)=>{const initial=__lensScroll.scrollTop;let last=initial,changed=false,quiet=performance.now(),frame;const timer=setTimeout(()=>{cancelAnimationFrame(frame);reject(Error('wheel did not settle'))},5000);const tick=now=>{const next=__lensScroll.scrollTop;if(next!==last){changed=true;quiet=now;last=next}if(changed&&now-quiet>=150){clearTimeout(timer);resolve(next);return}frame=requestAnimationFrame(tick)};frame=requestAnimationFrame(tick)});true`)
  await send('Input.dispatchMouseEvent',{type:'mouseWheel',x:r.x+r.w*.7,y:r.y+r.h/2,deltaY:delta,deltaX:0});await ev('__lensScrollDone')
 }
 await wheel(110)
 observations.scroll=await ev(`(()=>{const es=[...document.querySelectorAll('[data-liquid-option-active]')];return{r:${JSON.stringify(r)},viewport:[innerWidth,innerHeight],hitElement:document.elementFromPoint(${r.x+r.w*.7},${r.y+r.h/2})?.outerHTML.slice(0,500),active:es.map(e=>e.textContent.slice(0,40)),hit:document.elementFromPoint(${r.x+r.w*.7},${r.y+r.h/2})?.closest('[data-liquid-option]')?.textContent.slice(0,40),previous:__lensOption.dataset.liquidOptionActive,scroll:__lensScroll.scrollTop}})()`);await shot('after-scroll');await check('滚动后活动材质跟随实际命中，间隙无残留',`(()=>{const active=[...document.querySelectorAll('[data-liquid-option-active]')],hit=document.elementFromPoint(${r.x+r.w*.7},${r.y+r.h/2}).closest('[data-liquid-option]');return hit?active.length===1&&active[0]===hit:active.length===0})()`);await wheel(-15);await check('继续滚入下一行无需晃鼠标即可接管',`(()=>{const active=[...document.querySelectorAll('[data-liquid-option-active]')],hit=document.elementFromPoint(${r.x+r.w*.7},${r.y+r.h/2}).closest('[data-liquid-option]');return hit&&active.length===1&&active[0]===hit&&hit.dataset.liquidOptionWallpaper==='true'})()`)
 await away();observations.visibility=await ev(`(()=>{const visible=e=>{let r=e.getBoundingClientRect(),l=Math.max(0,r.left),t=Math.max(0,r.top),right=Math.min(innerWidth,r.right),bottom=Math.min(innerHeight,r.bottom);for(let p=e.parentElement;p;p=p.parentElement){const s=getComputedStyle(p),r=p.getBoundingClientRect();if(/hidden|clip|scroll|auto/.test(s.overflowX)){l=Math.max(l,r.left);right=Math.min(right,r.right)}if(/hidden|clip|scroll|auto/.test(s.overflowY)){t=Math.max(t,r.top);bottom=Math.min(bottom,r.bottom)}}return r.width>0&&r.height>0&&right>=l&&bottom>=t};const owners=[...document.querySelectorAll('[data-liquid-option-wallpaper]')],rows=[...document.querySelectorAll('[data-liquid-option=case-row]')];return{count:owners.length,outside:owners.filter(e=>!visible(e)).map(e=>({slot:e.dataset.slot,kind:e.dataset.liquidOption,text:e.textContent.slice(0,35)})),materialRows:rows.filter(e=>e.dataset.liquidOptionWallpaper).length,totalRows:rows.length}})()`);await check('长列表仅真实可见区保留图片/折射层',observations.visibility.outside.length===0&&observations.visibility.materialRows>0&&observations.visibility.materialRows<observations.visibility.totalRows,observations.visibility)
 await check('所有业务请求均被隔离且无运行时异常',`appearanceFixture.unexpected.length===0`)
 await check('二层网络拦截没有漏网',blocked.length===0&&errors.length===0,{blocked,errors})
}catch(e){checks.push({name:'fatal',passed:false,error:e.stack});console.error(e.stack);observations.failure=await ev(`({visibility:document.visibilityState,focus:document.hasFocus(),active:[...document.querySelectorAll('[data-liquid-option-active]')].map(e=>({text:e.textContent,attrs:[...e.attributes].map(a=>[a.name,a.value]),animations:e.getAnimations({subtree:true}).map(a=>({type:a.constructor.name,state:a.playState,time:a.currentTime,timing:a.effect?.getComputedTiming(),target:a.effect?.target?.outerHTML?.slice(0,300),pseudo:a.effect?.pseudoElement}))})),target:window.__lensOption?{connected:__lensOption.isConnected,attrs:[...__lensOption.attributes].map(a=>[a.name,a.value])}:null})`).catch(()=>null)}finally{
 await writeFile(join(OUT,'summary.json'),JSON.stringify({checks,observations,errors,blocked},null,2));if(injection)await send('Page.removeScriptToEvaluateOnNewDocument',{identifier:injection}).catch(()=>{});await fetch(CDP+'/json/close/'+target.id);ws.close()
}
if(checks.some(c=>!c.passed))process.exitCode=1
