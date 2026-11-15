import { requiredUiUrl, isolatedUiPages } from './isolated-ui.mjs'
// 当前真实 App + 完整虚构 API；只读浏览器界面，不连接正式库、ADB 或业务服务。
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
const APP = requiredUiUrl('SP_APP_URL')
const CDP = requiredUiUrl('SP_CDP')
const OUTPUT = process.env.SP_OUTPUT_DIR || join(tmpdir(), 'sudpanel-keyword-table-ui')
for (const address of [APP, CDP]) {
  const u = new URL(address)
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || ['18790', '9222', '9223'].includes(u.port)) throw Error('必须使用独立回环端口')
}
await mkdir(OUTPUT, { recursive: true })
const targets = await isolatedUiPages(APP, CDP)
const ws = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
let sequence = 0
const pending = new Map(), checks = [], evidence = {}
ws.addEventListener('message', event => { const m = JSON.parse(event.data); pending.get(m.id)?.(m); pending.delete(m.id) })
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error(method + ' deadline')) }, 20000)
  pending.set(id, message => { clearTimeout(timer); resolve(message) })
  ws.send(JSON.stringify({ id, method, params }))
})
const ev = async expression => {
  const m = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (m.error || m.result?.exceptionDetails) throw Error(JSON.stringify(m.error || m.result.exceptionDetails))
  return m.result.result.value
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const wait = async (expression, timeout = 10000) => {
  const end = Date.now() + timeout
  while (Date.now() < end) { if (await ev(expression)) return; await sleep(50) }
  throw Error('等待失败 ' + expression)
}
const check = (name, ok) => { checks.push({ name, passed: !!ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name) }
const screenshot = async name => {
  const value = await send('Page.captureScreenshot', { format: 'png' })
  if (value?.result?.data) await writeFile(join(OUTPUT, name), Buffer.from(value.result.data, 'base64'))
}
const click = selector => ev(`document.querySelector(${JSON.stringify(selector)})?.click()`)
const textClick = (text, root = 'document') => ev(`[...${root}.querySelectorAll('button')].find(element=>element.textContent.trim()===${JSON.stringify(text)})?.click()`)
const fill = (selector, value) => ev(`(()=>{const element=document.querySelector(${JSON.stringify(selector)});if(!element)throw Error('缺少输入框');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(element,${JSON.stringify(value)});element.dispatchEvent(new Event('input',{bubbles:true}))})()`)
const TABLE = `document.querySelector('[data-testid=logcat-keyword-menu]')`
const row = id => `document.querySelector('[data-testid=logcat-keyword-item-${id}]').closest('[data-liquid-option=keyword-row]')`
const keywordLayout = id => ev(`(()=>{
  const menu=${TABLE},row=document.querySelector('[data-testid=logcat-keyword-row-'+${id}+']'),header=menu.querySelector('[data-testid=logcat-keyword-header],thead tr');
  const rect=e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right,width:r.width,height:r.height}};
  return {header:[...header.children].map(rect),cells:[...row.children].map(rect),row:rect(row),dialog:rect(menu),delete:rect(row.querySelector('[data-testid=logcat-keyword-del-'+${id}+']')),material:row.style.getPropertyValue('--liquid-refraction'),glass:row.dataset.liquidOptionGlass};
})()`)
const columnsAligned = layout => layout.cells.length === 3 && layout.header.length === 3 && layout.cells.every((cell, i) => Math.abs(cell.left - layout.header[i].left) <= 2 && Math.abs(cell.right - layout.header[i].right) <= 2)
const openTable = async (mode = 'manage') => {
  await click(mode === 'manage' ? '[data-testid=logcat-keyword-table]' : '[data-testid=logcat-keyword-picker]')
  await wait(`!!${TABLE}&&!${TABLE}.textContent.includes('正在读取关键字表')`)
  await wait(`!${TABLE}.getAnimations().some(animation=>animation.playState==='running')`)
}
const closeTable = async () => {
  await textClick('关闭', TABLE)
  await wait(`!${TABLE}`)
}
const pointerClick = async point => {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y })
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 })
}
const pressKey = async key => {
  const code = key === ' ' ? 'Space' : key
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, text: key === 'Enter' ? '\r' : key, windowsVirtualKeyCode: key === ' ' ? 32 : 13 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: key === ' ' ? 32 : 13 })
}
const injection = `(() => {
  const f=window.keywordFixture={rows:[{id:1,keyword:'ALPHA',note:'首个备注'},{id:2,keyword:'BETA',note:'second searchable'}],nextId:3,gets:0,posts:0,puts:[],deletes:[],removedToasts:[],saveFail:false,createConflict:false,holdGet:false,releaseGet:null,releaseBackground:null,nextLines:0};
  const reply=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
  const clone=value=>JSON.parse(JSON.stringify(value));
  window.confirm=()=>{throw Error('禁止原生确认弹窗')};
  window.fetch=async(input,init)=>{
    const u=new URL(typeof input==='string'?input:input.url,location.href),p=u.pathname,m=init?.method||'GET',body=init?.body?JSON.parse(init.body):null;
    if(p==='/api/meta')return reply({name:'Fixture',version:'keyword-table-ui'});
    if(p==='/api/devices')return reply([{serial:'fictional-keyword-device',model:'虚构设备',status:'device'}]);
    if(p==='/api/runs'||p==='/api/perf/runs'||p==='/api/perf/runs/active')return reply([]);
    if(p==='/api/perf/runs/page')return reply({items:[],hasMore:false});
    if(p==='/api/logcat/keywords'&&m==='GET'){
      f.gets++;const captured=clone(f.rows);
      if(f.gets===1)await new Promise(resolve=>{f.releaseBackground=resolve});
      if(f.holdGet){f.holdGet=false;await new Promise(resolve=>{f.releaseGet=resolve})}
      return reply(captured);
    }
    if(p==='/api/logcat/keywords'&&m==='POST'){
      f.posts++;if(f.saveFail)return reply({message:'模拟保存失败，请保留草稿'},503);
      if(body.createOnly!==true)throw Error('表格新增必须使用createOnly');
      if(f.createConflict)return reply({message:'该关键字已存在，请编辑已有条目'},400);
      const item={id:f.nextId++,keyword:body.keyword.trim(),note:body.note.trim()};f.rows.unshift(item);return reply({ok:true,item,items:f.rows});
    }
    if(p.match(/\\/api\\/logcat\\/keywords\\/\\d+$/)&&m==='PUT'){
      const id=Number(p.split('/').at(-1));f.puts.push({id,...body});if(f.saveFail)return reply({message:'模拟编辑失败，请保留草稿'},503);
      f.rows=f.rows.map(row=>row.id===id?{id,keyword:body.keyword.trim(),note:body.note.trim()}:row);return reply({ok:true,items:f.rows});
    }
    if(p.match(/\\/api\\/logcat\\/keywords\\/\\d+$/)&&m==='DELETE'){
      const id=Number(p.split('/').at(-1));f.deletes.push(id);f.rows=f.rows.filter(row=>row.id!==id);return reply({ok:true,items:f.rows});
    }
    if(p==='/api/logcat/tail'){
      const n=f.nextLines;f.nextLines=0;return reply({lines:Array.from({length:n},(_,i)=>'10-20 16:00:00.000  1  1 I Fixture: '+(i%2?'MISS ':'HIT ')+i),anchor:'fixture-'+Date.now(),reset:n>0,deviceOffline:false});
    }
    if(p==='/api/logcat/clear')return reply({ok:true});
    if(p.startsWith('/api/'))return reply({message:'unhandled fixture '+p},404);
    throw Error('禁止非API网络请求 '+p);
  };
  window.captureFirstToast=()=>{
    f.toastSamples=[];const started=performance.now();
    const sample=()=>{const element=document.querySelector('[data-sonner-toast][data-front=true]');if(element){const rect=element.getBoundingClientRect(),style=getComputedStyle(element);f.toastSamples.push({at:performance.now()-started,x:rect.x,y:rect.y,width:rect.width,height:rect.height,opacity:Number(style.opacity),mounted:element.dataset.mounted,visible:element.dataset.visible,viewportWidth:innerWidth,viewportHeight:innerHeight})}if(performance.now()-started<1500)requestAnimationFrame(sample)};
    requestAnimationFrame(sample);
  };
  new MutationObserver(records=>records.forEach(record=>{
    const element=record.target;if(element.matches?.('[data-sonner-toast][data-removed=true]')){
      const style=getComputedStyle(element);f.removedToasts.push({front:element.dataset.front,y:style.getPropertyValue('--y'),transition:style.transitionProperty,duration:style.transitionDuration});
    }
  })).observe(document,{subtree:true,attributes:true,attributeFilter:['data-removed']});
})()`
const toolbarGeometry = () => ev(`(()=>{
  const root=document.querySelector('[data-testid=logcat-toolbar]'),origin=root.getBoundingClientRect();
  return [...root.children].map(element=>{const r=element.getBoundingClientRect();return {left:Math.round((r.left-origin.left+root.scrollLeft)*100)/100,top:Math.round((r.top-origin.top)*100)/100,width:Math.round(r.width*100)/100,height:Math.round(r.height*100)/100}});
})()`)
try {
  await send('Page.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
  await send('Page.addScriptToEvaluateOnNewDocument', { source: injection })
  await send('Page.navigate', { url: new URL('#/logcat', APP).href })
  await wait(`!!document.querySelector('[data-testid=logcat-keyword-table]')`)
  check('关键字表与选择按钮分别提供管理和选择入口', await ev(`!!document.querySelector('[data-testid=logcat-keyword-table]')&&document.querySelector('[data-testid=logcat-keyword-picker]').tagName==='BUTTON'`))
  check('过滤框右侧选择入口至少80×40px且可实际点击', await ev(`(()=>{const e=document.querySelector('[data-testid=logcat-keyword-picker]'),r=e.getBoundingClientRect();return r.width>=80&&r.height>=40&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`))
  await openTable()
  await screenshot('keyword-table-manage.png')
  const manageLayout = await keywordLayout(1)
  check('操作表头位于编辑删除按钮组正上方', await ev(`(()=>{const r=${row(1)},buttons=[...r.querySelectorAll('button')].map(e=>e.getBoundingClientRect()),label=document.querySelector('[data-testid=logcat-keyword-actions-title]').getBoundingClientRect();return Math.abs(label.left+label.width/2-(buttons[0].left+buttons.at(-1).right)/2)<=2})()`))
  check('管理模式编辑删除靠右排列，并距行右缘约40px', manageLayout.row.right - manageLayout.delete.right >= 36 && manageLayout.row.right - manageLayout.delete.right <= 48)
  check('关键字表读取并展示关键字及备注', await ev(`${TABLE}.textContent.includes('关键字表')&&!!document.querySelector('[data-testid=logcat-keyword-item-1]')&&${TABLE}.textContent.includes('second searchable')`))
  await fill('[aria-label="搜索关键字"]', 'second')
  check('可按备注查询，未匹配行隐藏', await ev(`!!document.querySelector('[data-testid=logcat-keyword-item-2]')&&!document.querySelector('[data-testid=logcat-keyword-item-1]')`))
  await fill('[aria-label="搜索关键字"]', '')
  await textClick('新增', TABLE)
  await fill('#keyword-table-name', 'GAMMA')
  await fill('#keyword-table-note', 'new keyword note')
  await ev('window.keywordFixture.holdGet=true')
  await textClick('刷新', TABLE)
  await wait(`typeof window.keywordFixture.releaseGet==='function'`)
  await click('[data-testid=logcat-keyword-save]')
  check('读取列表期间禁止写入，保留既有输入草稿', await ev(`document.querySelector('[data-testid=logcat-keyword-save]').matches(':disabled')&&window.keywordFixture.posts===0&&document.querySelector('#keyword-table-name').value==='GAMMA'`))
  await ev('window.keywordFixture.releaseGet()')
  await wait(`!document.querySelector('[data-testid=logcat-keyword-save]').matches(':disabled')`)
  await ev('window.keywordFixture.saveFail=true')
  await click('[data-testid=logcat-keyword-save]')
  await wait(`${TABLE}.querySelector('[role=alert]')?.textContent.includes('模拟保存失败')`)
  check('新增失败保留关键字和备注草稿，不伪造列表记录', await ev(`document.querySelector('#keyword-table-name').value==='GAMMA'&&document.querySelector('#keyword-table-note').value==='new keyword note'&&window.keywordFixture.rows.length===2`))
  await ev('window.keywordFixture.saveFail=false;window.captureFirstToast()')
  await click('[data-testid=logcat-keyword-save]')
  await wait(`!!document.querySelector('[data-testid=logcat-keyword-item-3]')`)
  await wait(`!!document.querySelector('[data-sonner-toast][data-front=true][data-mounted=true]')`)
  await sleep(600)
  evidence.firstToast = await ev('window.keywordFixture.toastSamples')
  const visibleSamples = evidence.firstToast.filter(sample => sample.opacity >= .99 && sample.mounted === 'true' && sample.visible !== 'false')
  const firstFaintVisible = evidence.firstToast.find(sample => sample.opacity > 0 && sample.mounted === 'true' && sample.visible !== 'false')
  const firstVisible = visibleSamples[0], finalVisible = visibleSamples.at(-1)
  check('首条提示入场动画首个可见帧位于屏幕中央', !!firstFaintVisible && Math.abs(firstFaintVisible.x + firstFaintVisible.width / 2 - firstFaintVisible.viewportWidth / 2) <= 2 && Math.abs(firstFaintVisible.y + firstFaintVisible.height / 2 - firstFaintVisible.viewportHeight / 2) <= 2)
  check('首条提示完全可见时位于屏幕中央', !!firstVisible && Math.abs(firstVisible.x + firstVisible.width / 2 - firstVisible.viewportWidth / 2) <= 2 && Math.abs(firstVisible.y + firstVisible.height / 2 - firstVisible.viewportHeight / 2) <= 2)
  check('成功提示稳定后保持屏幕中央', !!finalVisible && Math.abs(finalVisible.x + finalVisible.width / 2 - finalVisible.viewportWidth / 2) <= 2 && Math.abs(finalVisible.y + finalVisible.height / 2 - finalVisible.viewportHeight / 2) <= 2)
  await screenshot('keyword-table-toast.png')
  check('新增成功刷新列表并清空输入草稿', await ev(`window.keywordFixture.rows.length===3&&document.querySelector('#keyword-table-name').value===''&&document.querySelector('#keyword-table-note').value===''`))
  await ev('window.keywordFixture.releaseBackground()')
  await sleep(100)
  check('页面背景初始读取迟到不覆盖新增后的最新列表', await ev(`!!document.querySelector('[data-testid=logcat-keyword-item-3]')`))
  await textClick('编辑', row(1))
  check('点击编辑只打开对应草稿，不选择关键字或关闭表格', await ev(`!!${TABLE}&&document.querySelector('#keyword-table-name').value==='ALPHA'&&document.querySelector('#logcat-keyword').value===''`))
  await fill('#keyword-table-name', 'ALPHA-RENAMED')
  await fill('#keyword-table-note', 'updated note')
  await click('[data-testid=logcat-keyword-save]')
  await wait(`document.querySelector('[data-testid=logcat-keyword-item-1]')?.textContent==='ALPHA-RENAMED'`)
  check('编辑沿用原ID并保存名称和备注', await ev(`window.keywordFixture.puts.length===1&&window.keywordFixture.puts[0].id===1&&window.keywordFixture.rows.find(row=>row.id===1).note==='updated note'&&window.keywordFixture.rows.length===3`))
  check('新增提示不会破坏后排提示的堆叠位置', await ev(`(()=>{const element=document.querySelector('[data-sonner-toast][data-front=false][data-removed=false]');return !!element&&getComputedStyle(element).getPropertyValue('--y').includes('scale')})()`))
  await click('[data-testid=logcat-keyword-del-2]')
  await wait(`!!document.querySelector('[data-testid=action-confirmation]')`)
  check('点击删除只打开确认，不选择关键字或关闭表格', await ev(`!!${TABLE}&&document.querySelector('#logcat-keyword').value===''`))
  await wait(`!document.querySelector('[data-testid=action-confirmation]').getAnimations().some(animation=>animation.playState==='running')`)
  check('删除确认居中、按钮可点击且说明不清空日志', await ev(`(()=>{const element=document.querySelector('[data-testid=action-confirmation]'),r=element.getBoundingClientRect();return Math.abs(r.x+r.width/2-innerWidth/2)<=2&&Math.abs(r.y+r.height/2-innerHeight/2)<=2&&element.textContent.includes('已采集日志不会被清空')&&[...element.querySelectorAll('button')].filter(button=>['确认','取消'].includes(button.textContent.trim())).every(button=>{const b=button.getBoundingClientRect();return button.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))})})()`))
  await screenshot('keyword-table-delete-confirmation.png')
  await textClick('取消', `document.querySelector('[data-testid=action-confirmation]')`)
  await wait(`!document.querySelector('[data-testid=action-confirmation]')`)
  check('取消删除不发送DELETE且保留记录', await ev(`window.keywordFixture.deletes.length===0&&!!document.querySelector('[data-testid=logcat-keyword-item-2]')`))
  await click('[data-testid=logcat-keyword-del-2]')
  await wait(`!!document.querySelector('[data-testid=action-confirmation]')`)
  await textClick('确认', `document.querySelector('[data-testid=action-confirmation]')`)
  await wait(`!document.querySelector('[data-testid=logcat-keyword-item-2]')`)
  check('确认后删除指定ID并刷新表格', await ev(`window.keywordFixture.deletes.length===1&&window.keywordFixture.deletes[0]===2&&window.keywordFixture.rows.length===2`))
  await ev('window.keywordFixture.holdGet=true')
  await textClick('刷新', TABLE)
  await wait(`typeof window.keywordFixture.releaseGet==='function'`)
  await closeTable()
  await ev(`window.keywordFixture.rows=[{id:9,keyword:'FRESH',note:'current generation'}]`)
  await openTable()
  await wait(`!!document.querySelector('[data-testid=logcat-keyword-item-9]')`)
  await fill('#keyword-table-name', 'new-session-draft')
  await ev('window.keywordFixture.releaseGet()')
  await sleep(150)
  check('关闭后迟到读取不污染重开列表和新草稿', await ev(`!!document.querySelector('[data-testid=logcat-keyword-item-9]')&&!document.querySelector('[data-testid=logcat-keyword-item-1]')&&document.querySelector('#keyword-table-name').value==='new-session-draft'`))
  await fill('#keyword-table-name', 'FRESH')
  await fill('#keyword-table-note', 'must not replace existing note')
  const beforeDuplicate = await ev('window.keywordFixture.posts')
  await click('[data-testid=logcat-keyword-save]')
  await wait(`${TABLE}.querySelector('[role=alert]')?.textContent.includes('已存在')`)
  check('本地新建同名关键字明确拒绝且保留已有备注', await ev(`window.keywordFixture.posts===${beforeDuplicate}&&window.keywordFixture.rows[0].note==='current generation'&&document.querySelector('#keyword-table-note').value==='must not replace existing note'`))
  await fill('#keyword-table-name', 'RACE')
  await ev('window.keywordFixture.createConflict=true')
  await click('[data-testid=logcat-keyword-save]')
  await wait(`window.keywordFixture.posts===${beforeDuplicate + 1}&&!document.querySelector('[data-testid=logcat-keyword-save]').matches(':disabled')`)
  check('跨窗口重名由createOnly拒绝，不覆盖其它条目且保留新建草稿', await ev(`${TABLE}.querySelector('[role=alert]').textContent.includes('已存在')&&document.querySelector('#keyword-table-name').value==='RACE'&&window.keywordFixture.rows.length===1`))
  await ev('window.keywordFixture.createConflict=false')
  await fill('#keyword-table-name', 'portal-draft')
  await ev(`location.hash='#/dashboard'`)
  await wait(`!${TABLE}`)
  check('切换到其它页隐藏关键字表Portal', await ev(`!document.querySelector('[data-slot=dialog-overlay]')&&!document.querySelector('[role=dialog]')`))
  await ev(`location.hash='#/logcat'`)
  await wait(`!!${TABLE}`)
  check('切回上报查询恢复关键字表与未保存草稿', await ev(`document.querySelector('#keyword-table-name').value==='portal-draft'`))
  await closeTable()
  await openTable('select')
  check('选择按钮打开可选关键字表', await ev(`${TABLE}.textContent.includes('选择关键字')&&[...${TABLE}.querySelectorAll('button')].some(button=>button.textContent.trim()==='选择')`))
  await textClick('选择', row(9))
  await wait(`!${TABLE}`)
  check('选择关键字立即填入过滤框', await ev(`document.querySelector('#logcat-keyword').value==='FRESH'`))
  const longKeyword = 'LONG-' + '单行关键字'.repeat(35)
  const longNote = '完整备注只占一行，超过列宽可查看标题。'.repeat(8)
  await ev(`window.keywordFixture.rows.unshift({id:20,keyword:${JSON.stringify(longKeyword)},note:${JSON.stringify(longNote)}})`)
  await fill('#logcat-keyword', 'BEFORE-LONG-ROW')
  await openTable('select')
  await wait(`!!${row(20)}&&${row(20)}.style.getPropertyValue('--liquid-refraction').includes('url(')`)
  const layoutBefore = await keywordLayout(20)
  check('关键字表头和正文共用三列，不出现匿名列错位', columnsAligned(layoutBefore))
  check('删除按钮完整显示且右侧保留至少12px安全间距', layoutBefore.row.right - layoutBefore.delete.right >= 12)
  const hoverPoints = await ev(`(()=>{const row=${row(20)},r=row.getBoundingClientRect(),other=[...row.parentElement.children].find(e=>e!==row),o=other?.getBoundingClientRect();return [{x:r.left+24,y:r.top+r.height/2},...[...row.querySelectorAll('button')].map(e=>{const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}}),...(o?[{x:o.left+24,y:o.top+o.height/2}]:[])]})()`)
  evidence.keywordHoverLayouts = []
  for (let index = 0; index < 24; index++) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...hoverPoints[index % hoverPoints.length] })
    await sleep(35)
    evidence.keywordHoverLayouts.push(await keywordLayout(20))
  }
  check('跨关键字行和内部按钮悬停时列宽及窗口尺寸保持稳定', evidence.keywordHoverLayouts.every(layout => columnsAligned(layout) && Math.abs(layout.dialog.width - layoutBefore.dialog.width) <= 1 && Math.abs(layout.dialog.height - layoutBefore.dialog.height) <= 1))
  check('关键字整行保留常态透明果冻，不因悬停重建材质', evidence.keywordHoverLayouts.every(layout => layout.glass === 'true' && layout.material.includes('url(') && layout.material === layoutBefore.material))
  evidence.longRow = await ev(`(()=>{const tr=${row(20)},keyword=tr.querySelector('[data-testid=logcat-keyword-item-20]'),note=tr.children[1].firstElementChild,k=getComputedStyle(keyword),n=getComputedStyle(note),r=tr.getBoundingClientRect();return {height:r.height,keywordHeight:keyword.getBoundingClientRect().height,noteHeight:note.getBoundingClientRect().height,keywordLine:Number.parseFloat(k.lineHeight),noteLine:Number.parseFloat(n.lineHeight),keywordWhiteSpace:k.whiteSpace,noteWhiteSpace:n.whiteSpace,keywordOverflow:k.textOverflow,noteOverflow:n.textOverflow,title:keyword.title,noteTitle:note.title}})()`)
  check('长关键字和长备注各占单行，不撑高记录且保留完整标题', evidence.longRow.keywordWhiteSpace === 'nowrap' && evidence.longRow.noteWhiteSpace === 'nowrap' && evidence.longRow.keywordOverflow === 'ellipsis' && evidence.longRow.noteOverflow === 'ellipsis' && evidence.longRow.keywordHeight <= evidence.longRow.keywordLine + 1 && evidence.longRow.noteHeight <= evidence.longRow.noteLine + 1 && evidence.longRow.height <= 60 && evidence.longRow.title === longKeyword && evidence.longRow.noteTitle === longNote)
  check('选择按钮放大且桌面屏幕中可实际点击', await ev(`(()=>{const e=document.querySelector('[data-testid=logcat-keyword-select-20]'),r=e.getBoundingClientRect();return r.width>=72&&r.height>=40&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`))
  await screenshot('keyword-table-single-line.png')
  await closeTable()
  for (const target of ['关键字', '备注', '行内空白']) {
    await fill('#logcat-keyword', 'BEFORE-' + target)
    await openTable('select')
    const point = await ev(`(()=>{const tr=${row(20)},cell=tr.children[${target === '备注' ? 1 : 0}],e=${target === '行内空白' ? 'cell' : 'cell.firstElementChild'};e.scrollIntoView({block:'nearest',inline:'nearest'});const r=e.getBoundingClientRect();return {x:${target === '行内空白' ? 'r.left+3' : 'r.left+r.width/2'},y:r.top+r.height/2}})()`)
    await pointerClick(point)
    await wait(`!${TABLE}`)
    check(`真实鼠标点击${target}直接选择并保留完整关键字`, await ev(`document.querySelector('#logcat-keyword').value===${JSON.stringify(longKeyword)}`))
  }
  for (const key of ['Enter', ' ']) {
    await fill('#logcat-keyword', 'BEFORE-KEYBOARD-' + key)
    await openTable('select')
    await ev(`${row(20)}.focus()`)
    await pressKey(key)
    await wait(`!${TABLE}`)
    check(`${key === ' ' ? '空格' : key}键可选择聚焦整行`, await ev(`document.querySelector('#logcat-keyword').value===${JSON.stringify(longKeyword)}`))
  }
  await fill('#logcat-keyword', 'DO-NOT-SELECT-ACTIONS')
  await openTable('select')
  await ev(`[...${row(20)}.querySelectorAll('button')].find(e=>e.textContent.trim()==='编辑').focus()`)
  await pressKey('Enter')
  evidence.keyboardEdit = await ev(`({tableOpen:!!${TABLE},draft:document.querySelector('#keyword-table-name')?.value,filter:document.querySelector('#logcat-keyword').value,active:document.activeElement?.outerHTML})`)
  await wait(`document.querySelector('#keyword-table-name')?.value===${JSON.stringify(longKeyword)}`)
  check('选择模式用键盘编辑不触发行选择，保留过滤内容', await ev(`!!${TABLE}&&document.querySelector('#keyword-table-name').value===${JSON.stringify(longKeyword)}&&document.querySelector('#logcat-keyword').value==='DO-NOT-SELECT-ACTIONS'`))
  await click('[data-testid=logcat-keyword-del-20]')
  await wait(`!!document.querySelector('[data-testid=action-confirmation]')`)
  await textClick('取消', `document.querySelector('[data-testid=action-confirmation]')`)
  await wait(`!document.querySelector('[data-testid=action-confirmation]')`)
  check('选择模式删除与取消不误选，原记录与编辑草稿保留', await ev(`!!${TABLE}&&document.querySelector('#logcat-keyword').value==='DO-NOT-SELECT-ACTIONS'&&document.querySelector('#keyword-table-name').value===${JSON.stringify(longKeyword)}&&window.keywordFixture.deletes.length===1&&!!document.querySelector('[data-testid=logcat-keyword-item-20]')`))
  await closeTable()
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
  await fill('#logcat-keyword', 'BEFORE-NARROW-ROW')
  await openTable('select')
  check('390px表格自身横滚、关键字行不换行且页面不被撑宽', await ev(`(()=>{const list=document.querySelector('[data-testid=logcat-keyword-list]'),r=list.getBoundingClientRect(),tr=${row(20)};return list.scrollWidth>list.clientWidth&&getComputedStyle(list).overflowX==='auto'&&r.left>=0&&r.right<=innerWidth&&document.documentElement.scrollWidth<=innerWidth&&tr.getBoundingClientRect().height<=60})()`))
  check('390px横滚后选择、编辑和删除各按钮均可命中', await ev(`(()=>{const tr=${row(20)};return [...tr.querySelectorAll('button')].every(e=>{e.scrollIntoView({block:'nearest',inline:'center'});const r=e.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})})()`))
  await screenshot('keyword-table-single-line-narrow.png')
  const selectPoint = await ev(`(()=>{const e=document.querySelector('[data-testid=logcat-keyword-select-20]');e.scrollIntoView({block:'nearest',inline:'center'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`)
  await pointerClick(selectPoint)
  await wait(`!${TABLE}`)
  check('390px真实点击放大选择按钮后填入完整关键字', await ev(`document.querySelector('#logcat-keyword').value===${JSON.stringify(longKeyword)}`))
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
  await fill('#logcat-keyword', 'x'.repeat(201))
  await openTable()
  const beforeLong = await ev('window.keywordFixture.posts')
  await click('[data-testid=logcat-keyword-save]')
  await wait(`${TABLE}.querySelector('[role=alert]')?.textContent.includes('200')`)
  check('超过200字符的过滤词预填后本地明确报错，不截断提交', await ev(`document.querySelector('#keyword-table-name').value.length===201&&window.keywordFixture.posts===${beforeLong}`))
  await closeTable()
  await fill('#logcat-keyword', '')
  await ev('window.keywordFixture.nextLines=9')
  await textClick('开始监听')
  await wait(`document.querySelector('[data-testid=logcat-total-count]').textContent==='9'&&document.querySelector('[data-testid=logcat-shown-count]').textContent==='9'`)
  const small = await toolbarGeometry()
  evidence.smallGeometry = small
  evidence.countWidths = await ev(`['logcat-total-count','logcat-shown-count'].map(id=>{const element=document.querySelector('[data-testid='+id+']'),style=getComputedStyle(element);const probe=document.createElement('span');for(const property of ['fontFamily','fontSize','fontWeight','fontStyle','fontVariantNumeric','letterSpacing'])probe.style[property]=style[property];probe.textContent='000000000';probe.style.position='absolute';probe.style.visibility='hidden';document.body.append(probe);const expected=probe.getBoundingClientRect().width;probe.remove();return {id,width:element.getBoundingClientRect().width,expected,shrink:style.flexShrink,font:style.fontFamily}})`)
  check('两组统计数字分别预留9个等宽字符', evidence.countWidths.every(item => Math.abs(item.width - item.expected) <= 1 && item.shrink === '0'))
  await ev('window.keywordFixture.nextLines=100000')
  await wait(`document.querySelector('[data-testid=logcat-total-count]').textContent==='100000'&&document.querySelector('[data-testid=logcat-shown-count]').textContent==='100000'`, 20000)
  const large = await toolbarGeometry()
  evidence.largeGeometry = large
  check('个位增至六位计数时整行文字和全部按钮位置不变', JSON.stringify(small) === JSON.stringify(large))
  await screenshot('logcat-six-digit-counts.png')
  await fill('#logcat-keyword', 'HIT')
  await wait(`document.querySelector('[data-testid=logcat-shown-count]').textContent==='50000'`, 15000)
  const filtered = await toolbarGeometry()
  await click('[data-testid=logcat-keep-others]')
  await wait(`document.querySelector('[data-testid=logcat-shown-count]').textContent==='*'`)
  evidence.keptGeometry = await toolbarGeometry()
  check('保留其它上报切换时保持统计文字与全部按钮位置', JSON.stringify(filtered) === JSON.stringify(evidence.keptGeometry) && await ev(`document.querySelector('[data-testid=logcat-counts]').textContent.includes('筛后')&&document.querySelector('[data-testid=logcat-counts]').textContent.includes('行')`))
  await textClick('停止')
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
  await sleep(100)
  check('390px统计行不折行并提供自身横向滚动', await ev(`(()=>{const element=document.querySelector('[data-testid=logcat-toolbar]'),rect=element.getBoundingClientRect(),style=getComputedStyle(element);return style.whiteSpace==='nowrap'&&style.overflowX==='auto'&&element.scrollWidth>element.clientWidth&&element.clientHeight<50&&rect.left>=0&&rect.right<=innerWidth&&[...element.children].every(child=>{const r=child.getBoundingClientRect();return r.top>=rect.top&&r.bottom<=rect.bottom+1})})()`))
  check('窄窗口页面整体不被统计行撑宽', await ev('document.documentElement.scrollWidth<=innerWidth'))
  await ev(`document.querySelector('[data-testid=logcat-toolbar]').scrollLeft=10000`)
  check('窄窗口可横滚访问末尾导出按钮', await ev(`(()=>{const root=document.querySelector('[data-testid=logcat-toolbar]'),button=document.querySelector('[data-testid=logcat-export-metadata]'),r=root.getBoundingClientRect(),b=button.getBoundingClientRect();return root.scrollLeft>0&&b.right<=r.right+1&&b.left>=r.left})()`))
  await openTable()
  await textClick('新增', TABLE)
  await fill('#keyword-table-name', 'NARROW')
  await click('[data-testid=logcat-keyword-save]')
  await wait(`!!document.querySelector('[data-sonner-toast][data-front=true][data-mounted=true]')`)
  await sleep(450)
  check('390px首条当前提示保持屏幕正中且不溢出', await ev(`(()=>{const element=document.querySelector('[data-sonner-toast][data-front=true][data-removed=false]'),r=element.getBoundingClientRect();return element.textContent.includes('关键字已保存')&&Math.abs(r.x+r.width/2-innerWidth/2)<=2&&Math.abs(r.y+r.height/2-innerHeight/2)<=2&&r.left>=0&&r.right<=innerWidth})()`))
  await wait(`window.keywordFixture.removedToasts.length>0`, 7000)
  evidence.toastExit = await ev('window.keywordFixture.removedToasts')
  check('居中入场修复保留原提示的位移及透明退出动画', evidence.toastExit.some(item => /100%|40%/.test(item.y) && item.transition.includes('transform') && item.transition.includes('opacity') && /[1-9]/.test(item.duration)))
} catch (error) {
  check('关键字表界面专项无异常', false)
  console.error(error.stack)
} finally {
  const screenshot = await send('Page.captureScreenshot', { format: 'png' }).catch(() => null)
  if (screenshot?.result?.data) await writeFile(join(OUTPUT, 'keyword-table-ui.png'), Buffer.from(screenshot.result.data, 'base64'))
  await writeFile(join(OUTPUT, 'keyword-table-ui-results.json'), JSON.stringify({ checks, evidence }, null, 2))
  ws.close()
}
console.log(`${checks.filter(item => item.passed).length}/${checks.length} passed`)
if (checks.some(item => !item.passed)) process.exitCode = 1
