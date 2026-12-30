// 仅对本机静态服务注入夹具；测试程序单独创建并关闭自己的 CDP 标签。
import assert from 'node:assert/strict'
import {readFile, writeFile, mkdir} from 'node:fs/promises'
import {join} from 'node:path'

function isolated(key) {
  const url = new URL(process.env[key])
  assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && Number(url.port) >= 1024)
  assert(!['18790', '18890', '9222'].includes(url.port) && !url.username && !url.password)
  return url.origin
}
const app = isolated('SP_APP_URL'), cdp = isolated('SP_CDP')
assert.notEqual(app, cdp)
const tab = await (await fetch(cdp + '/json/new?about:blank', {method:'PUT'})).json()
const ws = new WebSocket(tab.webSocketDebuggerUrl)
await new Promise((resolve,reject) => {ws.onopen = resolve; ws.onerror = reject})
let number = 0
const pending = new Map()
const send = (method, params = {}) => new Promise((resolve,reject) => {
  const id = ++number
  const timer = setTimeout(() => {pending.delete(id);reject(Error(method + ' timeout'))}, 15000)
  pending.set(id, m => {clearTimeout(timer);m.error ? reject(Error(JSON.stringify(m.error))) : resolve(m.result)})
  ws.send(JSON.stringify({id,method,params}))
})
ws.onmessage = ({data}) => {
  const m = JSON.parse(data)
  if (m.method === 'Fetch.requestPaused') {
    const {requestId} = m.params
    void send('Fetch.fulfillRequest', {requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:'image/png'}],
      body:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a51kAAAAASUVORK5CYII='})
  } else {pending.get(m.id)?.(m);pending.delete(m.id)}
}
const ev = async expression => {
  const r = await send('Runtime.evaluate', {expression,returnByValue:true,awaitPromise:true})
  if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
  return r.result.value
}
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms))
const wait = async condition => {
  for (let i=0;i<120;i++) { if (await ev(condition)) return; await sleep(75) }
  throw Error('未满足：' + condition)
}
const checks = []
const check = (label, value) => { assert(value,label); checks.push(label); console.log('PASS',label) }
function scenario() {
  const upstream=window.fetch, id='10000000-0000-4000-8000-000000000001'
  const variants=['baseline','hidden'], test={id:'ready',name:'退出与准备',fields:['ready_btn'],scene:'JOINED'}
  const games=['示例甲','示例乙','待配置示例'].map((name,i)=>({
    id:i+1,name,shortName:name,mgid:'12345',roomId:i===2?'':'fixture-room',machineUid:'fixture-self'
  }))
  const roles={caseBatch:11,caseLeave:12,caseClear:13}
  const cases=Object.values(roles).map(id=>({id,groupId:1,name:'模板'+id,enabled:true}))
  const f=window.batchFixture={starts:[],reviews:[],run:null}
  const json=data=>new Response(JSON.stringify(data),{headers:{'Content-Type':'application/json'}})
  window.fetch=async(input,options)=>{
    const url=new URL(typeof input==='string'?input:input.url,location.href),path=url.pathname,method=options?.method??'GET'
    if(url.origin!==location.origin)throw Error('夹具阻止外部请求')
    if(path==='/api/devices')return json([{serial:'fixture-device',status:'device',model:'fixture'}])
    if(path==='/api/visibility/interfaces/state')return json({groups:[{id:1,name:'默认流程'}],cases,
      selection:{groupId:1,envId:1,...roles},envGroups:[],environments:[{id:1,name:'测试环境',groupId:null}]})
    if(path==='/api/visibility/options')return json({games,profileReady:true,entryText:'',gameName:'',cases:[test]})
    if(path.startsWith('/api/visibility/games/')&&path.endsWith('/calibration'))return json({width:640,height:900,points:{}})
    if(path==='/api/visibility/runs'&&method==='POST'){
      const body=JSON.parse(options.body),now=new Date().toISOString();f.starts.push(body)
      const selectedGames=body.gameIds.map(gid=>games.find(g=>g.id===gid))
      f.run={id,revision:1,status:'COMPLETED',startedAt:now,endedAt:now,stage:'已完成',restoration:'RESTORED',
        gameName:selectedGames.length+' 款游戏',games:selectedGames,selectedCases:body.caseIds,
        results:selectedGames.map(g=>({id:'g'+g.id+'-ready',caseId:'ready',gameId:g.id,gameName:g.name,name:test.name,
          fields:test.fields,scene:test.scene,status:'CAPTURED',note:'',verdict:'PENDING',
          ...Object.fromEntries(variants.map(v=>[v,{screenshot:'g'+g.id+'-ready-'+v+'.png',capturedAt:now,
            expected:{ready_btn:v==='hidden'},actual:{ready_btn:v==='hidden'},configStatus:'MATCH',debugHidden:true,sceneVerified:true}]))}))}
      return json(f.run)
    }
    if(path==='/api/visibility/runs')return json(f.run?[f.run]:[])
    if(path==='/api/visibility/runs/'+id+'/review'){
      const data=JSON.parse(options.body),result=f.run.results.find(x=>x.id===data.caseId)
      if(!result||data.expectedRevision!==f.run.revision)throw Error('invalid result/revision')
      f.reviews.push(data);result.note=data.note;result.verdict=data.verdict;f.run.revision++
      return json(f.run)
    }
    if(path==='/api/visibility/runs/'+id)return json(f.run)
    return upstream(input,options)
  }
}
const click=selector=>ev('document.querySelector('+JSON.stringify(selector)+').click()')
const option=(selector,value)=>ev('(()=>{const el=document.querySelector('+JSON.stringify(selector)+');el.value='+JSON.stringify(value)+';el.dispatchEvent(new Event("change",{bubbles:true}));})()')
const note=(selector,value)=>ev('(()=>{const el=document.querySelector('+JSON.stringify(selector)+');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(el,'+JSON.stringify(value)+');el.dispatchEvent(new Event("input",{bubbles:true}));})()')
try{
  const base=await readFile(new URL('./flicker-fixture.js',import.meta.url),'utf8')
  await send('Page.enable')
  await send('Fetch.enable',{patterns:[{urlPattern:app+'/api/visibility/runs/*/files/*'}]})
  await send('Page.addScriptToEvaluateOnNewDocument',{source:base+'\n;('+scenario.toString()+')()'})
  await send('Page.navigate',{url:app+'/#/visibility'})
  await wait("document.querySelector('[aria-label=\"选择 示例乙\"]') && !document.querySelector('[aria-label=\"选择 示例乙\"]').disabled")
  check('首页只显示功能标题，保留游戏选择与采集操作', await ev("document.querySelector('[data-testid=visibility-page] h1')?.textContent==='UI显隐'&&!document.querySelector('[data-testid=visibility-page] h1 + p')&&!!document.querySelector('[data-testid=visibility-start]')"))
  await click('[aria-label="选择 示例乙"]')
  await click('[aria-label="选择 示例甲"]')
  await click('[aria-label="选择 待配置示例"]')
  await wait("document.querySelector('[role=status]') && document.body.innerText.includes('待配置示例：房间 ID')")
  check('指出具体游戏的缺项，阻止开始', await ev("document.querySelector('[data-testid=visibility-start]').disabled"))
  await click('[aria-label="选择 待配置示例"]')
  await click('[data-testid=visibility-game-config-3]')
  await wait("document.querySelector('[role=dialog]')?.innerText.includes('待配置示例')")
  await ev("[...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent==='取消').click()")
  await wait("!document.querySelector('[role=dialog]') && document.querySelector('[aria-label=\"选择 待配置示例\"]').getAttribute('aria-checked')==='false'")
  check('编辑未选游戏不会加入队列',true)
  await ev("[...document.querySelectorAll('label')].find(l=>l.innerText.includes('已核对所选游戏')).querySelector('[role=checkbox]').click()")
  await wait("!document.querySelector('[data-testid=visibility-start]').disabled")
  await click('[data-testid=visibility-start]')
  await wait("!!document.querySelector('[data-testid=visibility-case-g2-ready]')")
  const requests=await ev('batchFixture.starts')
  assert.deepEqual(requests.map(x=>x.gameIds),[[2,1]])
  check('按勾选顺序单次提交全部游戏，保留接口确认',requests[0].setup.confirmed&&!('gameId' in requests[0]))
  const row=id=>'[data-testid=visibility-case-g'+id+'-ready]'
  const pickGame=id=>option('select[aria-label="查看游戏证据"]',String(id))
  check('同组双轮证据属于当前游戏',await ev("Array.from(document.querySelectorAll('[data-testid=visibility-case-g2-ready] img'),x=>x.getAttribute('src')).join(' ').includes('g2-ready-hidden.png') && !document.querySelector('[data-testid=visibility-case-g1-ready]')"))
  await note(row(2)+' textarea','乙草稿')
  await wait("document.body.innerText.includes('有未保存修改')")
  await pickGame(1)
  await wait("!!document.querySelector('[data-testid=visibility-case-g1-ready] textarea')")
  check('甲的判定与备注独立于乙',await ev("document.querySelector('[data-testid=visibility-case-g1-ready] textarea').value===''"))
  await option(row(1)+' select','FAIL');await note(row(1)+' textarea','甲隐藏轮仍可见')
  await ev("[...document.querySelectorAll('[data-testid=visibility-case-g1-ready] button')].find(b=>b.textContent==='保存人工判定').click()")
  await wait("batchFixture.reviews.length===1")
  const reviews=await ev('batchFixture.reviews')
  check('审核定位到游戏与用例复合结果',reviews[0].caseId==='g1-ready'&&reviews[0].verdict==='FAIL'&&reviews[0].note==='甲隐藏轮仍可见')
  await pickGame(2)
  await wait("document.querySelector('[data-testid=visibility-case-g2-ready] textarea')?.value==='乙草稿'")
  check('切回游戏仍保留其未保存备注',true)
  await mkdir(process.env.SP_OUTPUT_DIR,{recursive:true})
  await writeFile(join(process.env.SP_OUTPUT_DIR,'visibility-batch-ui.json'),JSON.stringify({passed:checks.length,checks},null,2))
}finally{
  ws.close()
  await fetch(cdp+'/json/close/'+tab.id).catch(()=>{})
}
