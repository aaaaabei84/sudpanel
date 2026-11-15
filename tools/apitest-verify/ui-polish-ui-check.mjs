import { requiredUiUrl } from './isolated-ui.mjs'
// Dropdown clipping, independent opacity, stable panels, wallpaper alignment and list transitions. All APIs synthetic.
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
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error('CDP deadline ' + method)) }, 15000)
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
// 等新文档夹具身份就绪，避免读到卸载中的旧DOM或尚未创建的根节点。
const reload = async () => { const token = await ev('appearanceFixture.loadToken'); await send('Page.reload'); await wait(`window.appearanceFixture?.loadToken&&appearanceFixture.loadToken!==${JSON.stringify(token)}`) }
const check = async (name, expression, detail) => { const passed = typeof expression === 'string' ? !!await ev(expression) : !!expression; checks.push({ name, passed, detail }); console.log((passed ? 'PASS ' : 'FAIL ') + name) }
const point = expression => ev(`(()=>{const e=${expression},r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`)
const move = async p => send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p })
const clickAt = async p => { await move(p); await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...p }); await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, ...p }) }
const key = async (name, code) => { for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code }) }
const shot = async name => { const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); await writeFile(join(OUT, name + '.png'), Buffer.from(r.data, 'base64')) }
const clickText = async text => ev(`[...document.querySelectorAll('button')].find(e=>e.getClientRects().length&&e.textContent.trim()===${JSON.stringify(text)}).click()`)
const changeRange = async (label,value) => ev(`(()=>{const e=document.querySelector('input[aria-label="${label}"]');if(!e)return false;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(String(value))});e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)
const record = expression => ev(`window.__recording=new Promise(resolve=>{const rows=[],start=performance.now();const tick=now=>{rows.push((${expression}));if(now-start<600)requestAnimationFrame(tick);else resolve(rows)};requestAnimationFrame(tick)});true`)
try {
  await send('Page.enable');await send('Runtime.enable');await send('Page.bringToFront');await send('Network.enable');await send('Network.setCacheDisabled',{cacheDisabled:true});await send('Emulation.setFocusEmulationEnabled',{enabled:true});await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:2,mobile:false});await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]})
  const fixture=await readFile(join(HERE,'flicker-fixture.js'),'utf8')
  const extra=String.raw`(()=>{const base=window.fetch;localStorage.setItem('sudpanel.walkthrough.selection.v1','[1,2,3]');window.fetch=async(input,init)=>{const u=new URL(typeof input==='string'?input:input.url,location.href),p=u.pathname,m=init?.method||'GET';const reply=x=>new Response(JSON.stringify(x),{headers:{'Content-Type':'application/json'}});if(m==='GET'&&p==='/api/walkthrough/points')return reply(Array.from({length:8},(_,i)=>({id:i+1,direction:i%2?'MGTOAPP':'APPTOMG',stateName:'mock_state_'+i,description:'测试点 '+(i+1),enabled:true})));if(m==='GET'&&['/api/walkthrough/configs','/api/walkthrough/runs'].includes(p))return reply([]);return base(input,init)}})()`
  injection=(await send('Page.addScriptToEvaluateOnNewDocument',{source:fixture+'\n;'+extra})).identifier
  await send('Page.navigate',{url:APP+'#/apitest'});await wait(`window.appearanceFixture?.synthetic&&document.querySelector('[aria-label="用例管理"]')`);await ev('appearanceFixture.seedVisualImage()');await reload();await wait(`document.documentElement?.dataset.customBackground==='true'&&document.querySelector('[data-testid=quick-open]')`);await sleep(500)
  await ev(`document.querySelector('[data-testid=quick-open]').querySelector('button,[role=button]').click()`);await wait(`document.querySelector('[role=tablist]')`);await sleep(700)
  await check('请求标签没有额外方形边框',`(()=>{const shell=document.querySelector('[role=tablist] [role=tab]').parentElement,s=getComputedStyle(shell);return s.borderTopWidth==='0px'&&s.boxShadow==='none'})()`)
  await check('折叠胶囊标题背后没有矩形底框',`(()=>{const e=document.querySelector('details:not([open]):has(> summary)');if(!e)return false;const s=getComputedStyle(e);return s.backgroundColor==='rgba(0, 0, 0, 0)'&&s.borderTopColor==='rgba(0, 0, 0, 0)'})()`)
  const dialog=`document.querySelector('[data-slot=dialog-content]')`
  await move({x:1437,y:3});await sleep(1750)
  await record(`(()=>{const r=${dialog}.getBoundingClientRect();return {x:r.x,y:r.y}})()`)
  await move(await point(dialog+`.querySelector('[data-slot=dialog-title]')`));const panel=await ev('__recording');observations.hoverPanel=panel
  await check('移入窗口内容不触发上下跳动',Math.max(...panel.map(x=>x.y))-Math.min(...panel.map(x=>x.y))<.05)
  const select=`[...document.querySelectorAll('[data-slot=dialog-content] button[data-slot=select-trigger]')].find(e=>e.textContent.includes('新请求草稿'))`
  await clickAt(await point(select));await wait(`document.querySelector('[role=option]')`);await sleep(500)
  const bounds=()=>ev(`(()=>{const vp=document.querySelector('[data-radix-select-viewport]'),r=vp.getBoundingClientRect();return [...vp.querySelectorAll('[role=option]')].filter(e=>{const b=e.getBoundingClientRect();return b.bottom>r.top+10&&b.top<r.bottom-10}).map(e=>{const b=e.getBoundingClientRect(),s=getComputedStyle(e,'::after'),m=s.transform==='none'?new DOMMatrixReadOnly():new DOMMatrixReadOnly(s.transform);return {left:b.left+b.width*(1-m.a)/2-r.left,right:r.right-(b.right+b.width*(m.a-1)/2),radius:parseFloat(s.borderRadius)}})})()`)
  observations.menu=await bounds();await check('下拉果冻左右边缘完整显示',observations.menu.length>0&&observations.menu.every(x=>x.left>=0&&x.right>=0&&x.radius>=10),observations.menu)
  await wait(`document.activeElement?.matches('[role=option]')`);await key('End',35);await sleep(500)
  await check('下拉底部滚动箭头没有矩形长条材质',`(()=>{const e=document.querySelector('[data-slot=select-scroll-up-button]');return !!e&&['none','normal'].includes(getComputedStyle(e,'::after').content)&&!e.hasAttribute('data-liquid-option-glass')})()`)
  await check('末项能完整进入菜单并保持键盘可选',`(()=>{const e=[...document.querySelectorAll('[role=option]')].at(-1),r=e.getBoundingClientRect(),v=document.querySelector('[data-radix-select-viewport]').getBoundingClientRect();return document.activeElement===e&&r.top>=v.top&&r.bottom<=v.bottom+.1})()`)
  await check('菜单边缘不显示半行透明横条',`(()=>{const v=document.querySelector('[data-radix-select-viewport]'),r=v.getBoundingClientRect();return [...v.querySelectorAll('[role=option]')].every(e=>{const b=e.getBoundingClientRect();return b.bottom<=r.top||b.top>=r.bottom||(b.top>=r.top&&b.bottom<=r.bottom+.1)||getComputedStyle(e).opacity==='0'})})()`)
  await shot('dropdown-bottom');await key('Escape',27);await wait(`!document.querySelector('[role=option]')`);await sleep(180)
  await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:2,mobile:false});await sleep(400)
  await clickAt(await point(select));await wait(`document.querySelector('[role=option]')`);await sleep(500)
  observations.narrowMenu=await bounds();await check('窄窗下拉胶囊也完整显示',observations.narrowMenu.length>0&&observations.narrowMenu.every(x=>x.left>=0&&x.right>=0),observations.narrowMenu)
  await key('End',35);await sleep(300);await check('窄窗菜单不超出屏幕且末项可见',`(()=>{const e=document.querySelector('[data-slot=select-content]'),r=e.getBoundingClientRect(),last=[...e.querySelectorAll('[role=option]')].at(-1);return r.left>=0&&r.right<=innerWidth&&document.activeElement===last&&getComputedStyle(last).opacity==='1'})()`)
  await shot('dropdown-narrow');await key('Escape',27);await wait(`!document.querySelector('[role=option]')`);await sleep(180);await key('Escape',27);await wait(`!document.querySelector('[data-slot=dialog-content]')`)
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:2,mobile:false});await sleep(300)
  await ev(`document.querySelector('button[aria-label="外观设置"]').click()`);await wait(`document.querySelector('[data-testid=appearance-dialog]')`)
  const hasOpacity=await ev(`!!document.querySelector('input[aria-label="交互控件不透明度"]')`);await check('外观含独立交互控件不透明度',hasOpacity)
  if(hasOpacity){
    const original=await ev('({surface:appearanceFixture.saved.settings.surfaceOpacity,opacity:appearanceFixture.saved.settings.controlOpacity??0})')
    for(const opacity of [0,100]) {
      await changeRange('交互控件不透明度',opacity);await sleep(200)
      await check('控件不透明度端点 '+opacity+' 保留字形与面板设置',`document.documentElement.style.getPropertyValue('--control-opacity')===String(${opacity}/100)&&document.documentElement.style.getPropertyValue('--surface-opacity')===String(${original.surface}/100)&&getComputedStyle(document.querySelector('[aria-label="外观设置"]')).opacity==='1'`)
    }
    await changeRange('交互控件不透明度',65);await sleep(250)
    await check('控件预览独立于面板且文字保持不透明',`document.documentElement.style.getPropertyValue('--control-opacity')==='0.65'&&document.documentElement.style.getPropertyValue('--surface-opacity')===String(${original.surface}/100)&&getComputedStyle(document.querySelector('[aria-label="外观设置"]')).opacity==='1'`)
    await clickText('取消');await wait(`!document.querySelector('[data-testid=appearance-dialog]')`);await check('取消恢复控件不透明度且不保存',`document.documentElement.style.getPropertyValue('--control-opacity')===String(${original.opacity}/100)&&appearanceFixture.puts===0`)
    await ev(`document.querySelector('button[aria-label="外观设置"]').click()`);await wait(`document.querySelector('[data-testid=appearance-dialog]')`);await changeRange('交互控件不透明度',72);await clickText('保存外观');await wait(`!document.querySelector('[data-testid=appearance-dialog]')`);await check('保存持久化独立数值并保留面板设置和背景',`appearanceFixture.saved.settings.controlOpacity===72&&appearanceFixture.saved.settings.surfaceOpacity===${original.surface}&&!!appearanceFixture.saved.background`)
    await reload();await wait(`document.documentElement?.style.getPropertyValue('--control-opacity')==='0.72'`);await check('重载恢复保存的独立透明度',true)
    await ev('appearanceFixture.external({controlOpacity:0})');await reload();await wait(`document.querySelector('[aria-label="用例管理"]')`)
  }
  await ev(`document.querySelector('[aria-label="用例管理"]').click()`);await wait(`document.querySelector('[data-testid=case-pick-4]')`);await sleep(500)
  await wait(`document.querySelector('[data-testid=case-pick-4]')?.closest('[data-liquid-option]')?.dataset.liquidOptionWallpaper==='true'`)
  // Scroll exact pixels, then inspect the wallpaper's absolute origin at every rendered frame.
  await sleep(500)
  observations.wallpaper=await ev(`new Promise(resolve=>{const e=document.querySelector('[data-testid=case-pick-4]')?.closest('[data-liquid-option]');if(!e){resolve({missing:true});return}let scroll=e.parentElement;while(scroll&&scroll.scrollHeight<=scroll.clientHeight+2)scroll=scroll.parentElement;window.__wallpaperScroll=scroll;const rows=[];let n=0;const frame=()=>{scroll.scrollTop+=2;requestAnimationFrame(()=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e,'::after'),m=new DOMMatrixReadOnly(s.transform),p=s.backgroundPosition.split(',').at(-1).trim().split(' ').map(parseFloat);rows.push({x:r.left+e.clientLeft+e.clientWidth*(1-m.a)/2+p[0]*m.a,y:r.top+e.clientTop+e.clientHeight*(1-m.d)/2+p[1]*m.d,scroll:scroll.scrollTop});if(++n<30)frame();else resolve({rows})})};frame()})`)
  if(observations.wallpaper.rows){const a=observations.wallpaper.rows;await check('用例滚动时壁纸保持视口原点',Math.max(...a.map(x=>x.y))-Math.min(...a.map(x=>x.y))<1.1&&a.at(-1).scroll>a[0].scroll,observations.wallpaper)}else await check('用例滚动时壁纸保持视口原点',false,observations.wallpaper)
  const wheelPoint=await point(`document.querySelector('[data-testid=case-pick-4]')`)
  await ev(`window.__wheelFrames=[];window.__wheelDone=false;const start=performance.now();const sample=()=>{const e=document.querySelector('[data-testid=case-pick-4]').closest('[data-liquid-option]'),r=e.getBoundingClientRect(),s=getComputedStyle(e,'::after'),m=new DOMMatrixReadOnly(s.transform),p=s.backgroundPosition.split(',').at(-1).trim().split(' ').map(parseFloat);__wheelFrames.push({y:r.top+e.clientTop+e.clientHeight*(1-m.d)/2+p[1]*m.d,scroll:__wallpaperScroll.scrollTop,ready:e.dataset.liquidOptionWallpaper==='true'});if(performance.now()-start<600)requestAnimationFrame(sample);else __wheelDone=true};requestAnimationFrame(sample)`)
  await send('Input.dispatchMouseEvent',{type:'mouseWheel',...wheelPoint,deltaX:0,deltaY:70});await wait(`__wheelDone`)
  observations.wheel=await ev('__wheelFrames');const wheel=observations.wheel
  await check('真实滚轮逐帧保持背景原点',wheel.every(r=>r.ready)&&Math.max(...wheel.map(r=>r.y))-Math.min(...wheel.map(r=>r.y))<1.1&&wheel.at(-1).scroll>wheel[0].scroll, wheel)
  await key('Escape',27);await wait(`!document.querySelector('[data-slot=dialog-content]')`);await ev(`location.hash='#/verify'`);await wait(`document.querySelector('[data-testid=walk-point-1]')`);await sleep(700)
  const order=`[...document.querySelectorAll('[data-slot=card]')].find(e=>e.textContent.includes('执行顺序 ·'))`
  await ev(`document.querySelector('main').scrollTop=document.querySelector('main').scrollHeight`);await sleep(400)
  await ev(`[...${order}.querySelectorAll('button')].find(e=>e.getAttribute('aria-label')==='移除 测试点 2').click()`)
  await check('删除立即更新真实顺序并保留不可交互退出动画',`(()=>{const g=${order}.querySelector('[data-list-ghost]');return !!g&&g.inert&&g.getAttribute('aria-hidden')==='true'&&g.getAnimations().length>0&&document.querySelector('[data-testid=walk-point-2] [role=checkbox]').getAttribute('aria-checked')==='false'})()`)
  await sleep(300);await check('退出副本和动画按时回收',`!document.querySelector('[data-list-ghost]')`)
  await ev(`document.querySelector('[data-testid=walk-point-2] [role=checkbox]').click()`)
  await check('新增有淡入和相邻位移过渡',`!!${order}.querySelector('[data-animated-list]')&&${order}.getAnimations({subtree:true}).length>0`)
  await sleep(300);await shot('walk-order-transitions')
  await ev(`window.__moveButton=[...${order}.querySelectorAll('button')].find(e=>e.getAttribute('aria-label')==='上移 测试点 2');__moveButton.focus();__moveButton.click()`)
  await check('重排保留焦点且真实顺序立即更新',`document.activeElement===__moveButton&&${order}.getAnimations({subtree:true}).length>0&&[...document.querySelector('[data-testid=walk-order]').children][1].textContent.includes('测试点 2')`)
  for(let i=0;i<6;i++) {await ev(`document.querySelector('[data-testid=walk-point-2] [role=checkbox]').click()`);await sleep(35)}
  await sleep(350);await check('快速连续增删不残留副本或重复行',`!document.querySelector('[data-list-ghost]')&&[...document.querySelector('[data-testid=walk-order]').children].filter(e=>e.textContent.includes('测试点 2')).length===1`)
  await ev(`document.documentElement.dataset.reducedEffects='true'`);await ev(`[...${order}.querySelectorAll('button')].find(e=>e.getAttribute('aria-label')==='移除 测试点 2').click()`);await check('减少特效时增删立即完成无退出副本',`!document.querySelector('[data-list-ghost]')&&${order}.getAnimations({subtree:true}).length===0`)
  await check('全程没有漏网请求或浏览器异常',`appearanceFixture.unexpected.length===0&&${blocked.length}===0&&${errors.length}===0`)
}catch(e){checks.push({name:'fatal',passed:false,error:e.stack});console.error(e.stack);observations.failure=await ev('({body:document.body.innerText,fixture:appearanceFixture.requests,unexpected:appearanceFixture.unexpected})').catch(()=>null);await shot('failure').catch(()=>{})}finally{
  await writeFile(join(OUT,'summary.json'),JSON.stringify({checks,observations,blocked,errors},null,2));if(injection)await send('Page.removeScriptToEvaluateOnNewDocument',{identifier:injection}).catch(()=>{});ws.close();await fetch(CDP+'/json/close/'+target.id).catch(()=>{})
}
console.log(checks.filter(c=>c.passed).length+'/'+checks.length+' UI polish checks passed');if(checks.some(c=>!c.passed))process.exitCode=1
