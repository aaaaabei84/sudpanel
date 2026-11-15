import { requiredUiUrl, isolatedUiPages } from './isolated-ui.mjs'
// 真实浏览器与虚构 API；不访问正式库、设备或任何业务地址。
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
const APP = requiredUiUrl('SP_APP_URL')
const CDP = requiredUiUrl('SP_CDP')
const OUTPUT = process.env.SP_OUTPUT_DIR || join(tmpdir(), 'sudpanel-case-group-ui')
for (const address of [APP, CDP]) {
  const url = new URL(address)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port === '18790') throw Error('需要独立本机端口')
}
await mkdir(OUTPUT, { recursive: true })
const targets = await isolatedUiPages(APP, CDP)
const ws = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
let sequence = 0
const pending = new Map(), checks = []
ws.addEventListener('message', event => { const message = JSON.parse(event.data); pending.get(message.id)?.(message); pending.delete(message.id) })
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error(method + ' deadline')) }, 15000)
  pending.set(id, message => { clearTimeout(timer); resolve(message) })
  ws.send(JSON.stringify({ id, method, params }))
})
const ev = async expression => {
  const message = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (message.error || message.result?.exceptionDetails) throw Error(JSON.stringify(message.error || message.result.exceptionDetails))
  return message.result.result.value
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const wait = async expression => { for (let i = 0; i < 120; i++) { if (await ev(expression)) return; await sleep(50) }; throw Error('等待失败 ' + expression) }
const check = (name, ok) => { checks.push({ name, passed: !!ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name) }
const click = selector => ev(`document.querySelector(${JSON.stringify(selector)})?.click()`)
const group = name => ev(`[...document.querySelectorAll('span[title]')].find(element=>element.title===${JSON.stringify(name)})?.click()`)
const chooseEnv = value => ev(`(()=>{const element=document.querySelector('[data-testid=case-group-env]');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(element,${JSON.stringify(String(value))});element.dispatchEvent(new Event('change',{bubbles:true}))})()`)
const closeCaseManager = async () => {
  await ev(`document.querySelector('[data-testid=case-group-env-bar]').closest('[role=dialog]').querySelector('[data-slot=dialog-close]').click()`)
  await wait(`!document.querySelector('[data-testid=case-group-env-bar]')`)
}
const checkInheritedScenario = async (name, envName) => {
  await click('[data-testid=scenario-create]')
  await wait(`!!document.querySelector('select[aria-label="步骤环境 1"]')`)
  check(name, await ev(`(()=>{const select=document.querySelector('select[aria-label="步骤环境 1"]');return select.value!==''&&select.selectedOptions[0].textContent===${JSON.stringify(envName)}&&document.querySelector('select[aria-label="步骤用例 1"]').value==='13'&&!!document.querySelector('[data-testid^="scenario-step-assertions-"]')})()`))
  await ev(`document.querySelector('select[aria-label="步骤环境 1"]').closest('[role=dialog]').querySelector('[data-slot=dialog-close]').click()`)
  await wait(`!document.querySelector('select[aria-label="步骤环境 1"]')`)
}
const injection = `(() => {
  const f=window.groupFixture={ungroupedEnvId:null,deleteFail:false,deletes:0,runs:[],groups:[
    {id:101,name:'GROUP-A',envId:1,caseCount:1},{id:102,name:'GROUP-B',envId:2,caseCount:1},{id:103,name:'GROUP-C',envId:null,caseCount:0}],cases:[
    {id:11,name:'CASE-A',method:'GET',url:'https://example.invalid/a',groupId:101,enabled:true},
    {id:12,name:'CASE-B',method:'GET',url:'https://example.invalid/b',groupId:102,enabled:true},
    {id:13,name:'CASE-U',method:'GET',url:'https://example.invalid/u',groupId:null,enabled:true}]};
  window.confirm=()=>{throw Error('禁止原生确认弹窗')};
  const reply=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});
  window.fetch=async(input,init)=>{
    const u=new URL(typeof input==='string'?input:input.url,location.href),p=u.pathname,m=init?.method||'GET',body=init?.body?JSON.parse(init.body):null;
    if(p==='/api/meta')return reply({version:'fixture'});
    if(p==='/api/devices'||p==='/api/runs'||p==='/api/perf/runs'||p==='/api/perf/runs/active')return reply([]);
    if(p==='/api/perf/runs/page')return reply({items:[],hasMore:false});
    if(p==='/api/apitest/cases')return reply(f.cases);
    if(p==='/api/apitest/case-groups')return reply(f.groups);
    if(p==='/api/apitest/case-groups/ungrouped-environment'){
      if(m==='PUT')f.ungroupedEnvId=body.envId;
      return reply({envId:f.ungroupedEnvId});
    }
    if(p.match(/\\/case-groups\\/\\d+\\/environment$/)){
      const g=f.groups.find(g=>g.id===Number(p.split('/').at(-2)));g.envId=body.envId;return reply(g);
    }
    if(p==='/api/apitest/case-groups/batch-delete'){
      f.deletes++;if(f.deleteFail)return reply({message:'模拟删除失败，未修改任何分组'},503);
      f.groups=f.groups.filter(g=>!body.ids.includes(g.id));f.cases=f.cases.map(c=>body.ids.includes(c.groupId)?{...c,groupId:null}:c);
      return reply({ok:true,deleted:body.ids.length});
    }
    if(p==='/api/apitest/run'){
      f.runs.push(body);await new Promise(resolve=>setTimeout(resolve,50));return reply([]);
    }
    if(p==='/api/apitest/envs')return reply([{id:1,name:'环境一',isDefault:true},{id:2,name:'环境二',isDefault:false}]);
    if(p==='/api/apitest/vars')return reply({base:[],header:[],body:[]});
    if(p==='/api/apitest/sign')return reply({env:1,enabled:false,ready:false});
    if(p==='/api/apitest/capabilities')return reply({methods:['GET'],systemVariables:[]});
    if(p==='/api/apitest/batches'||p==='/api/apitest/scenarios'||p==='/api/apitest/codes'||p==='/api/logcat/keywords')return reply([]);
    return reply({message:'unhandled fixture '+p},404);
  };
})()`
try {
  await send('Page.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
  await send('Page.addScriptToEvaluateOnNewDocument', { source: injection })
  await send('Page.navigate', { url: new URL('#/apitest', APP).href })
  await wait(`!!document.querySelector('[role=button][aria-label="用例管理"]')`)
  await click('[role=button][aria-label="用例管理"]')
  await wait(`!!document.querySelector('[data-testid=case-group-pick-101]')`)
  await wait(`!document.querySelector('[data-testid=case-group-env-bar]').closest('[role=dialog]').getAnimations().some(animation=>animation.playState==='running')`)
  check('真实分组提供多选，全选不含全部与未分组', await ev(`document.querySelectorAll('[data-testid^="case-group-pick-"]').length===3`))
  const geometry = await ev(`(()=>{const element=document.querySelector('[data-testid=case-group-env-bar]'),rect=element.getBoundingClientRect();return {top:rect.top,height:rect.height,next:element.nextElementSibling.getBoundingClientRect().top}})()`)
  check('全部不提供环境绑定', await ev(`!document.querySelector('[data-testid=case-group-env]')&&document.querySelector('[data-testid=case-group-env-bar]').textContent.includes('按各用例所属分组')`))
  await group('未分组')
  await wait(`!!document.querySelector('[data-testid=case-group-env]')`)
  check('未分组可选择环境，默认沿用默认环境', await ev(`document.querySelector('[data-testid=case-group-env]').value===''&&!document.querySelector('[data-testid=case-group-env]').disabled`))
  await chooseEnv(2)
  await wait(`window.groupFixture.ungroupedEnvId===2&&!document.querySelector('[data-testid=case-group-env]').disabled`)
  check('未分组环境独立保存，不改真实分组绑定', await ev(`window.groupFixture.groups.find(group=>group.id===101).envId===1&&document.querySelector('[data-testid=case-group-env]').value==='2'`))
  await group('GROUP-A')
  await wait(`!!document.querySelector('[data-testid=case-pick-11]')`)
  const groupedGeometry = await ev(`(()=>{const element=document.querySelector('[data-testid=case-group-env-bar]'),rect=element.getBoundingClientRect();return {top:rect.top,height:rect.height,next:element.nextElementSibling.getBoundingClientRect().top}})()`)
  check('切换全部、未分组和真实分组不改变环境栏与下方布局位置', JSON.stringify(geometry) === JSON.stringify(groupedGeometry))
  if (JSON.stringify(geometry) !== JSON.stringify(groupedGeometry)) console.log('layout evidence', geometry, groupedGeometry)
  await chooseEnv('')
  await wait(`window.groupFixture.groups.find(group=>group.id===101).envId===null&&!document.querySelector('[data-testid=case-group-env]').disabled`)
  check('真实分组可以清除绑定回到默认环境', await ev(`document.querySelector('[data-testid=case-group-env]').value===''`))
  await group('全部')
  await click('[data-testid=case-pick-13]')
  await group('GROUP-A')
  await ev(`document.querySelector('[data-testid=case-pick-11]').closest('.group').querySelector('button[title="单条执行"]').click()`)
  await wait(`window.groupFixture.runs.length===1&&!document.querySelector('button[title="单条执行"]').disabled`)
  check('直接运行用例不会勾选该用例', await ev(`document.querySelector('[data-testid=case-pick-11]').getAttribute('aria-checked')==='false'`))
  await group('全部')
  check('直接运行保留之前其它用例的勾选状态', await ev(`document.querySelector('[data-testid=case-pick-13]').getAttribute('aria-checked')==='true'&&document.querySelector('[data-testid=case-pick-11]').getAttribute('aria-checked')==='false'`))
  await closeCaseManager()
  await wait(`document.querySelector('[data-testid=api-run-plan]')?.textContent.includes('CASE-U')`)
  check('未分组绑定后主执行计划显示实际环境与来源', await ev(`document.querySelector('[data-testid=api-run-plan]').textContent.includes('环境二 · 未分组绑定')`))
  await checkInheritedScenario('未分组绑定后请求链副本固定当前实际环境', '环境二')
  await click('[role=button][aria-label="用例管理"]')
  await wait(`!!document.querySelector('[data-testid=case-group-env-bar]')`)
  await group('未分组')
  await chooseEnv('')
  await wait(`window.groupFixture.ungroupedEnvId===null&&!document.querySelector('[data-testid=case-group-env]').disabled`)
  await closeCaseManager()
  check('清除未分组绑定后主执行计划恢复默认环境', await ev(`document.querySelector('[data-testid=api-run-plan]').textContent.includes('环境一 · 默认兜底')&&!document.querySelector('[data-testid=api-run-plan]').textContent.includes('环境二')`))
  await checkInheritedScenario('清除未分组绑定后新建副本固定默认环境', '环境一')
  await click('[role=button][aria-label="用例管理"]')
  await wait(`!!document.querySelector('[data-testid=case-group-env]')`)
  await chooseEnv(2)
  await wait(`window.groupFixture.ungroupedEnvId===2&&!document.querySelector('[data-testid=case-group-env]').disabled`)
  await group('GROUP-A')
  await click('[data-testid=case-group-pick-101]')
  await click('[data-testid=case-group-pick-102]')
  check('勾选分组不会切换正在查看的分组', await ev(`!!document.querySelector('[data-testid=case-pick-11]')&&!document.querySelector('[data-testid=case-pick-12]')`))
  await click('[data-testid=case-groups-delete-selected]')
  await wait(`!!document.querySelector('[data-testid=case-groups-delete-dialog]')`)
  check('批量删除在屏幕中间确认并明确保留用例', await ev(`(()=>{const element=document.querySelector('[data-testid=case-groups-delete-dialog]'),rect=element.getBoundingClientRect();return Math.abs(rect.top+rect.height/2-innerHeight/2)<2&&element.textContent.includes('不会删除用例')&&element.textContent.includes('GROUP-A')&&element.textContent.includes('GROUP-B')})()`))
  await ev(`document.querySelector('[data-testid=case-groups-delete-dialog] button').focus()`)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await wait(`!document.querySelector('[data-testid=case-groups-delete-dialog]')`)
  check('取消删除保留全部分组、用例和分组勾选', await ev(`window.groupFixture.deletes===0&&window.groupFixture.groups.length===3&&document.querySelector('[data-testid=case-group-pick-101]').getAttribute('aria-checked')==='true'`))
  await ev('window.groupFixture.deleteFail=true')
  await click('[data-testid=case-groups-delete-selected]')
  await click('[data-testid=case-groups-delete-confirm]')
  await wait(`window.groupFixture.deletes===1&&!document.querySelector('[data-testid=case-groups-delete-confirm]').disabled`)
  check('删除失败保留待删名单、分组与用例供重试', await ev(`window.groupFixture.groups.length===3&&window.groupFixture.cases.length===3&&!!document.querySelector('[data-testid=case-groups-delete-dialog]')&&document.querySelector('[data-testid=case-group-pick-101]').getAttribute('aria-checked')==='true'`))
  await ev('window.groupFixture.deleteFail=false')
  await click('[data-testid=case-groups-delete-confirm]')
  await wait(`window.groupFixture.deletes===2&&!document.querySelector('[data-testid=case-groups-delete-dialog]')&&!document.querySelector('[data-testid=case-group-pick-101]')`)
  check('成功整批删除并转到未分组，已有用例全部保留', await ev(`window.groupFixture.groups.length===1&&window.groupFixture.cases.length===3&&window.groupFixture.cases.every(c=>c.groupId==null)&&document.querySelector('[data-testid=case-group-env]').value==='2'&&document.querySelector('[data-testid=case-pick-13]').getAttribute('aria-checked')==='true'`))
  await click('[data-testid=case-groups-select-all]')
  check('删除后全选只包含剩余真实分组', await ev(`document.querySelector('[data-testid=case-group-pick-103]').getAttribute('aria-checked')==='true'&&document.querySelector('[data-testid=case-groups-delete-selected]').textContent.includes('(1)')`))
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
  check('窄窗口环境栏保持50像素，不挤出窗口', await ev(`(()=>{const rect=document.querySelector('[data-testid=case-group-env-bar]').getBoundingClientRect();return rect.height===50&&rect.left>=0&&rect.right<=innerWidth})()`))
} catch (error) {
  check('浏览器专项无异常', false)
  console.error(error.stack)
} finally {
  const screenshot = await send('Page.captureScreenshot', { format: 'png' }).catch(() => null)
  if (screenshot?.result?.data) await writeFile(join(OUTPUT, 'case-groups.png'), Buffer.from(screenshot.result.data, 'base64'))
  await writeFile(join(OUTPUT, 'case-group-ui-results.json'), JSON.stringify(checks, null, 2))
  ws.close()
}
console.log(`${checks.filter(check => check.passed).length}/${checks.length} passed`)
if (checks.some(check => !check.passed)) process.exitCode = 1
