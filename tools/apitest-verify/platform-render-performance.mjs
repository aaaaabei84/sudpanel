import { requiredUiUrl } from './isolated-ui.mjs'
// 全平台共享渲染性能量测：合成数据与隔离GPU浏览器，不连接正式后端或设备。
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
const check = async (name, expression, detail) => { const passed = typeof expression === 'string' ? !!await ev(expression) : !!expression; checks.push({ name, passed, detail }); console.log((passed ? 'PASS ' : 'FAIL ') + name) }
const point = expression => ev(`(()=>{const e=${expression},r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`)
const move = async p => send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p })
const clickAt = async p => { await move(p); await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...p }); await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, ...p }) }
const key = async (name, code) => { for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code }) }
const shot = async name => { const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); await writeFile(join(OUT, name + '.png'), Buffer.from(r.data, 'base64')) }
const clickText = async text => ev(`[...document.querySelectorAll('button')].find(e=>e.getClientRects().length&&e.textContent.trim()===${JSON.stringify(text)}).click()`)
const changeRange = async (label,value) => ev(`(()=>{const e=document.querySelector('input[aria-label="${label}"]');if(!e)return false;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(String(value))});e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)
const record = expression => ev(`window.__recording=new Promise(resolve=>{const rows=[],start=performance.now();const tick=now=>{rows.push((${expression}));if(now-start<600)requestAnimationFrame(tick);else resolve(rows)};requestAnimationFrame(tick)});true`)
const metrics = async () => Object.fromEntries((await send('Performance.getMetrics')).metrics.map(x=>[x.name,x.value]))
const phase = async (name, action) => {
  const before=await metrics();await ev('__renderPerf.reset()');const start=Date.now()
  await action()
  const after=await metrics(), counters=await ev('({...__renderPerf.counts,filters:document.querySelectorAll("filter").length,ghosts:document.querySelectorAll("[data-list-ghost]").length})')
  observations[name]={wallMs:Date.now()-start,...counters,metrics:Object.fromEntries(['TaskDuration','ScriptDuration','LayoutDuration','RecalcStyleDuration','LayoutCount','RecalcStyleCount'].map(k=>[k,after[k]-before[k]])),heapBytes:after.JSHeapUsedSize,nodes:after.Nodes}
  console.log(name+': '+JSON.stringify(observations[name]))
}
const nav=async route=>{await ev(`location.hash='#/${route}'`);await sleep(350)}
const closeDialog=async()=>{await ev(`document.querySelector('[data-slot=dialog-content] [data-slot=dialog-close]')?.click()`);await wait(`!document.querySelector('[data-slot=dialog-content]')`)}
const cases = async () => {
  await nav('apitest');await wait(`document.querySelector('[aria-label="用例管理"]')`);await ev(`document.querySelector('[aria-label="用例管理"]').click()`);await wait(`document.querySelector('[data-testid=case-pick-4]')`);await sleep(600)
  await ev(`window.__scrollList=document.querySelector('[data-testid=case-pick-4]');while(__scrollList&&__scrollList.scrollHeight<=__scrollList.clientHeight+2)__scrollList=__scrollList.parentElement;true`)
  for (const direction of [1,-1]) for(let n=0;n<12;n++){await ev(`__scrollList.scrollTop+=${direction*100}`);await sleep(60)}
  await closeDialog();await sleep(300)
}
const quick=async()=>{
  await ev(`document.querySelector('[data-testid=quick-open]').querySelector('button,[role=button]').click()`);await wait(`document.querySelector('[role=tablist]')`);await sleep(400)
  for(let n=0;n<2;n++){
    await clickAt(await point(`[...document.querySelectorAll('[data-slot=select-trigger]')].find(e=>e.getClientRects().length&&e.textContent.includes('新请求草稿'))`));await wait(`document.activeElement?.matches('[role=option]')`);await key('End',35);await sleep(300);await key('Home',36);await sleep(300);await key('Escape',27);await wait(`!document.querySelector('[role=option]')`);await sleep(180)
  }
  await closeDialog();await sleep(300)
}
try {
  await send('Page.enable');await send('Runtime.enable');await send('Page.bringToFront');await send('Network.enable');await send('Network.setCacheDisabled',{cacheDisabled:true});await send('Emulation.setFocusEmulationEnabled',{enabled:true});await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:2,mobile:false});await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});await send('Performance.enable')
  const fixture=await readFile(join(HERE,'flicker-fixture.js'),'utf8')
  const extra=String.raw`(()=>{
    const f=appearanceFixture, base=window.fetch;let logs=0;
    const reply=x=>new Response(JSON.stringify(x),{headers:{'Content-Type':'application/json'}});
    window.fetch=async(input,init)=>{
      const u=new URL(typeof input==='string'?input:input.url,location.href),p=u.pathname,m=init?.method||'GET';
      if(m==='GET'&&p==='/api/walkthrough/points')return reply(Array.from({length:60},(_,i)=>({id:i+1,direction:i%2?'MGTOAPP':'APPTOMG',stateName:'mock_state_'+i,description:'测试点 '+(i+1),enabled:true})));
      if(m==='GET'&&['/api/walkthrough/configs','/api/walkthrough/runs'].includes(p))return reply([]);
      if(m==='GET'&&p==='/api/logcat/keywords')return reply(Array.from({length:100},(_,i)=>({id:i+1,keyword:'MOCK_'+i,note:'虚构备注 '+i})));
      if(m==='POST'&&p==='/api/logcat/tail'){const n=logs?10:1505,lines=Array.from({length:n},()=> '10-26 12:00:00.123  1000  1001 I MOCK: {"index":'+(++logs)+',"message":"MOCK_LOG_LINE"}');return reply({lines,anchor:lines.at(-1),reset:false,deviceOffline:false})}
      const r=await base(input,init);
      if(p==='/api/monitor'&&m==='GET'){const v=await r.json(),last=v.liveSampling.samples.at(-1);v.liveSampling.samples=Array.from({length:300},(_,i)=>({index:last.index-299+i,sample:{...last.sample,cpuPercent:80+i%37,tsMillis:last.sample.tsMillis-(299-i)*250,quality:{...last.sample.quality,offsetMs:i*250}}}));return reply(v)}
      return r;
    };
    const p=window.__renderPerf={counts:{},reset(){this.counts={rects:0,computed:0,png:0,decode:0,raf:0,pngMs:0};}};p.reset();
    const rect=Element.prototype.getBoundingClientRect;Element.prototype.getBoundingClientRect=function(){p.counts.rects++;return rect.call(this)};
    const css=window.getComputedStyle;window.getComputedStyle=function(...args){p.counts.computed++;return css.apply(this,args)};
    const png=HTMLCanvasElement.prototype.toDataURL;HTMLCanvasElement.prototype.toDataURL=function(...args){p.counts.png++;const t=performance.now(),v=png.apply(this,args);p.counts.pngMs+=performance.now()-t;return v};
    const decode=HTMLImageElement.prototype.decode;HTMLImageElement.prototype.decode=function(){p.counts.decode++;return decode.call(this)};
    const raf=window.requestAnimationFrame;window.requestAnimationFrame=function(callback){return raf.call(window,t=>{p.counts.raf++;callback(t)})};
  })()`
  injection=(await send('Page.addScriptToEvaluateOnNewDocument',{source:fixture+'\n;'+extra})).identifier
  await send('Page.navigate',{url:APP+'#/apitest'});await wait(`window.appearanceFixture?.synthetic&&document.querySelector('[aria-label="用例管理"]')`);await ev('appearanceFixture.seedVisualImage()');await send('Page.reload');await wait(`document.documentElement?.dataset.customBackground==='true'&&document.querySelector('[data-testid=quick-open]')`);await sleep(800)
  observations.renderer=await ev(`(()=>{const gl=document.createElement('canvas').getContext('webgl'),ext=gl.getExtension('WEBGL_debug_renderer_info');return gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)})()`)
  await check('使用硬件GPU渲染器',!/swiftshader|llvmpipe|software/i.test(observations.renderer))
  for(let cycle=1;cycle<=3;cycle++){
    await phase('cases-'+cycle,cases);await phase('quick-'+cycle,quick)
    await phase('monitor-'+cycle,async()=>{await nav('monitor');await wait(`document.querySelector('[data-testid=monitor-live-count]')`);await sleep(2200)})
    await phase('walk-'+cycle,async()=>{await nav('verify');await wait(`document.querySelector('[data-testid=walk-point-1]')`);await clickText('全选当前筛选');await sleep(350);await clickText('清空');await sleep(350)})
    await phase('performance-page-'+cycle,async()=>{await nav('perf');await sleep(500)})
    await phase('dashboard-'+cycle,async()=>{await nav('dashboard');await sleep(500)})
    await send('HeapProfiler.collectGarbage')
    const retained=await metrics();observations['retained-'+cycle]={heapBytes:retained.JSHeapUsedSize,nodes:retained.Nodes,filters:await ev('document.querySelectorAll("filter").length')}
  }
  await phase('logcat',async()=>{await nav('logcat');await wait(`document.querySelector('[data-testid=logcat-page]')`);await clickText('开始监听');await wait(`document.querySelector('[data-testid=logcat-total-count]').textContent.includes('1,')||document.querySelector('[data-testid=logcat-total-count]').textContent.match(/15[0-9][0-9]/)`);await sleep(2300);await clickText('停止');await sleep(400)})
  await nav('apitest');await move({x:1438,y:3});await sleep(2000)
  await phase('idle',()=>sleep(2200));await check('静置无持续动画帧或贴图生成',observations.idle.raf===0&&observations.idle.png===0)
  await phase('monitor-updates',async()=>{await nav('monitor');await sleep(1000);await ev('__renderPerf.reset()');await sleep(3000)})
  await check('未留下退出副本',`!document.querySelector('[data-list-ghost]')`)
  await check('所有API由本机夹具接管',`appearanceFixture.unexpected.length===0&&${blocked.length}===0&&${errors.length}===0`)
}catch(e){checks.push({name:'fatal',passed:false,error:e.stack});console.error(e.stack);observations.failure=await ev('({body:document.body.innerText,unexpected:appearanceFixture.unexpected})').catch(()=>null);await shot('failure').catch(()=>{})}finally{
  await writeFile(join(OUT,'summary.json'),JSON.stringify({checks,observations,blocked,errors},null,2));if(injection)await send('Page.removeScriptToEvaluateOnNewDocument',{identifier:injection}).catch(()=>{});ws.close();await fetch(CDP+'/json/close/'+target.id).catch(()=>{})
}
if(checks.some(c=>!c.passed))process.exitCode=1
