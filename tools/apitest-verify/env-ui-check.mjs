import { requiredUiUrl, isolatedUiPages } from './isolated-ui.mjs'
// 环境切换用真实浏览器与独立实例验证；全部数据都是本机虚构值。
const CDP = requiredUiUrl('SP_CDP')
const APP = requiredUiUrl('SP_APP_URL')
const base = new URL('/api/apitest', APP).href
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const targets = await isolatedUiPages(APP, CDP)
const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl)
await new Promise(resolve => ws.addEventListener('open', resolve))
let next = 0
const pending = new Map()
ws.addEventListener('message', e => {
  const msg = JSON.parse(e.data)
  if (pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
  }
})
const send = (method, params) => new Promise(resolve => {
  const id = ++next
  pending.set(id, resolve)
  ws.send(JSON.stringify({ id, method, params }))
})
const ev = async expression => {
  const msg = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (msg.error || msg.result.exceptionDetails) throw new Error(JSON.stringify(msg.error || msg.result.exceptionDetails))
  return msg.result.result.value
}
let total = 0, failures = 0
const check = (name, ok) => { total++; if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`) }
const api = async (path, method = 'GET', body) => {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) })
  if (!res.ok) throw new Error(`fixture HTTP ${res.status}`)
  const text = await res.text()
  return text ? JSON.parse(text) : undefined
}
const seeded = []
let boundGroup, originalDefault
try {
  for (const name of ['A', 'B']) {
    const env = await api('/envs', 'POST', { name: `env-regression-${name}-${Date.now()}` })
    seeded.push(env.id)
    await api('/vars', 'PUT', { env: env.id, base: [{ name: 'base', value: `https://${name.toLowerCase()}.invalid` }],
      header: [{ name: 'header', value: name }], body: [{ name: 'body', value: name }] })
    await api('/sign', 'PUT', { env: env.id, enabled: false, appId: `app-${name}`, appSecret: `dummy-${name}`, nonce: '', mgId: '' })
  }
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
  await send('Page.navigate', { url: APP })
  await sleep(1200)
  await ev(`([...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='接口测试') || {}).click?.()`)
  await sleep(500)
  await ev(`([...document.querySelectorAll('[data-testid="entry-card"]')].find(x=>x.textContent.includes('用例管理')) || [...document.querySelectorAll('div.cursor-pointer')].find(x=>x.textContent.includes('用例管理')))?.click()`)
  await sleep(400)
  await ev(`(()=>{window.envCaseManager=document.querySelector('[data-testid=case-manager-dialog]');window.envParentMaterial=getComputedStyle(window.envCaseManager).backgroundColor;window.envParentOverlayColor=getComputedStyle(window.envCaseManager.previousElementSibling).backgroundColor})()` )
  await ev(`(()=>{window.envStableFetch=window.fetch;window.envPrimaryFrames=[];const start=performance.now();const record=()=>{const e=document.querySelector('[aria-label="用例管理"]');window.envPrimaryFrames.push({height:e.getBoundingClientRect().height,sign:e.textContent.includes('自动签名')});if(performance.now()-start<600)requestAnimationFrame(record)};record();window.fetch=async(input,init)=>{const u=new URL(typeof input==='string'?input:input.url,location.href);if(['/api/apitest/sign','/api/apitest/vars'].includes(u.pathname))await new Promise(r=>setTimeout(r,250));return window.envStableFetch(input,init)}})()`)
  await ev(`([...document.querySelectorAll('[data-testid="entry-card"]')].find(x=>x.textContent.includes('环境设置')) || [...document.querySelectorAll('div.cursor-pointer')].find(x=>x.textContent.includes('环境设置')))?.click()`)
  await sleep(500)
  await ev(`window.fetch=window.envStableFetch;void 0`)
  check('同环境读取期间主页面签名提示与卡片高度不抽空', await ev(`window.envPrimaryFrames.length>5&&window.envPrimaryFrames.every(f=>f.sign)&&Math.max(...window.envPrimaryFrames.map(f=>f.height))-Math.min(...window.envPrimaryFrames.map(f=>f.height))<1`))
  const choose = async id => { await ev(`document.querySelector('[data-testid="env-card-${id}"]')?.click()`); await sleep(100) }
  const values = () => ev(`[...document.querySelectorAll('[role=dialog] input')].map(x=>x.value)`)
  check('环境打开时父用例管理持续可见且底板颜色不突变', await ev(`!!window.envCaseManager&&window.envCaseManager.isConnected&&getComputedStyle(window.envCaseManager).display!=='none'&&getComputedStyle(window.envCaseManager).backgroundColor===window.envParentMaterial`))
  check('环境叠层沿用原遮罩底色，不抽空一级页面遮罩', await ev(`(()=>{const e=window.envCaseManager.previousElementSibling;return e?.getAttribute('data-slot')==='dialog-overlay'&&getComputedStyle(e).backgroundColor===window.envParentOverlayColor})()`))
  check('首次打开即展示所有环境卡片', await ev(`!!document.querySelector('[data-testid="env-card-${seeded[0]}"]')`))
  const fill = async (selector, value) => ev(`(()=>{const x=document.querySelector(${JSON.stringify(selector)}); if(!x) throw new Error('缺少输入框'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(x,${JSON.stringify(value)}); x.dispatchEvent(new Event('input',{bubbles:true}));})()`)
  const click = selector => ev(`document.querySelector(${JSON.stringify(selector)})?.click()`)
  const wait = async expression => { for (let i=0;i<80;i++) { if(await ev(expression)) return; await sleep(50) }; throw new Error('等待环境操作超时') }
  await choose(seeded[0]); await sleep(250)
  check('环境设置提供重命名入口', await ev(`!!document.querySelector('[data-testid="env-rename"]')`))
  if (await ev(`!!document.querySelector('[data-testid="env-rename"]')`)) {
    const before = (await api('/envs')).find(e => e.id === seeded[0])
    boundGroup = await api('/case-groups', 'POST', { name: `rename-binding-${Date.now()}`, envId: seeded[0] })
    await fill('[role=dialog] input[value="https://a.invalid"]', 'https://a-draft.invalid')
    await click('[data-testid="env-rename"]')
    check('改名预填当前名称且限制60字符', await ev(`document.querySelector('[data-testid="env-rename-input"]')?.value === ${JSON.stringify(before.name)} && document.querySelector('[data-testid="env-rename-input"]')?.maxLength===60`))
    await fill('[data-testid="env-rename-input"]', '   ')
    check('空白名称不能保存', await ev(`document.querySelector('[data-testid="env-rename-save"]')?.disabled===true`))
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await wait(`!document.querySelector('[data-testid="env-rename-input"]')`)
    check('Esc只取消改名，保留环境窗口与变量草稿', (await values()).includes('https://a-draft.invalid'))
    await click('[data-testid="env-rename"]')
    await fill('[data-testid="env-rename-input"]', (await api('/envs')).find(e => e.id === seeded[1]).name)
    await click('[data-testid="env-rename-save"]')
    await wait(`!!document.querySelector('[data-testid="env-rename-error"]')`)
    check('重名提示清楚，保留编辑内容', await ev(`document.querySelector('[data-testid="env-rename-error"]')?.textContent.includes('已有名为') && !!document.querySelector('[data-testid="env-rename-input"]')`))
    const renamed = `改名验证-${Date.now()}`
    await fill('[data-testid="env-rename-input"]', `  ${renamed}  `)
    await ev(`window.renameFetch=window.fetch; window.renameWrites=0; window.fetch=(...args)=>{ if(String(args[0]).endsWith('/envs/${seeded[0]}') && args[1]?.method==='PUT') {window.renameWrites++; return Promise.resolve(new Response(JSON.stringify({message:'模拟保存失败'}),{status:503,headers:{'Content-Type':'application/json'}}))}; return window.renameFetch(...args) }`)
    await click('[data-testid="env-rename-save"]')
    await wait(`document.querySelector('[data-testid="env-rename-error"]')?.textContent.includes('模拟保存失败')`)
    check('网络失败保留新名称及变量草稿且不自动重试', await ev(`window.renameWrites===1 && document.querySelector('[data-testid="env-rename-input"]')?.value===${JSON.stringify(`  ${renamed}  `)}`) && (await values()).includes('https://a-draft.invalid'))
    await ev(`window.fetch=(...args)=>{ if(String(args[0]).endsWith('/envs/${seeded[0]}') && args[1]?.method==='PUT') {window.renameWrites++; return new Promise(resolve=>{window.releaseRename=()=>resolve(window.renameFetch(...args))})}; return window.renameFetch(...args) }`)
    await click('[data-testid="env-rename-save"]')
    await wait(`typeof window.releaseRename==='function'`)
    await click('[data-testid="env-rename-save"]'); await choose(seeded[1])
    await ev(`document.querySelector('[role=dialog]')?.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`)
    check('保存期间防重复、切环境及关闭', await ev(`window.renameWrites===2 && document.querySelector('[data-testid="env-rename-save"]')?.disabled===true && !!document.querySelector('[data-testid="env-rename-input"]')`) && (await values()).includes('https://a-draft.invalid'))
    await ev(`window.releaseRename()`)
    await wait(`!document.querySelector('[data-testid="env-rename-input"]')`)
    await ev(`window.fetch=window.renameFetch`)
    const saved = (await api('/envs')).find(e => e.id === seeded[0])
    check('改名去首尾空格并保留环境ID与排序', saved.name===renamed && saved.sortOrder===before.sortOrder && saved.isDefault===before.isDefault && await ev(`document.querySelector('[data-testid="env-card-${seeded[0]}"]')?.textContent.includes(${JSON.stringify(renamed)})`))
    check('改名不改变量、签名密钥及分组绑定', (await api(`/vars?env=${seeded[0]}`)).base[0].value==='https://a.invalid' && (await api(`/sign/secret?env=${seeded[0]}`)).appSecret==='dummy-A' && (await api('/case-groups')).find(g=>g.id===boundGroup.id).envId===seeded[0])
    check('改名成功后未保存变量仍留在编辑器', (await values()).includes('https://a-draft.invalid'))
    await fill('[role=dialog] input[value="https://a-draft.invalid"]', 'https://a.invalid')
    await choose(1); await sleep(250)
    originalDefault = (await api('/envs')).find(e => e.id === 1).name
    await click('[data-testid="env-rename"]')
    await fill('[data-testid="env-rename-input"]', '默认环境改名验证')
    await ev(`document.querySelector('[data-testid="env-rename-input"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,keyCode:229,bubbles:true}))`)
    await sleep(100)
    check('中文输入法确认候选时不误保存', await ev(`!!document.querySelector('[data-testid="env-rename-input"]')`) && (await api('/envs')).some(e=>e.id===1&&e.name===originalDefault))
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
    check('窄窗口的改名保存和取消按钮可见可点击', await ev(`['env-rename-save','env-rename-cancel'].every(id=>{const e=document.querySelector('[data-testid="'+id+'"]'),r=e?.getBoundingClientRect();return r&&r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})`))
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    await wait(`!document.querySelector('[data-testid="env-rename-input"]')`)
    check('默认环境可改名且默认身份不变', (await api('/envs')).some(e=>e.id===1&&e.isDefault&&e.name==='默认环境改名验证') && await ev(`document.querySelector('[data-testid="env-card-1"]')?.textContent.includes('默认')`))
    await api('/envs/1','PUT',{name:originalDefault})
    await choose(seeded[0]); await sleep(250)
  }
  await choose(seeded[0]); await sleep(250)
  check('切换到 A 加载 A 的基址', (await values()).includes('https://a.invalid'))
  await choose(seeded[1]); await sleep(250)
  check('切换到 B 加载 B 的基址并清掉 A', (await values()).includes('https://b.invalid') && !(await values()).includes('https://a.invalid'))
  await ev(`([...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent.trim()==='签名'))?.click()`)
  check('签名表单与当前环境一致', await ev(`document.querySelector('#api-sign-appid')?.value === 'app-B'`))
  // 故意让 A 后返回，B 先返回，压住网络乱序造成的串环境。
  await ev(`window.envOriginalFetch=window.fetch; window.fetch=async (...args)=>{
    const result=await window.envOriginalFetch(...args); const url=String(args[0]);
    if(url.includes('env=${seeded[0]}')) await new Promise(r=>setTimeout(r,500)); return result;
  }`)
  await choose(seeded[0])
  check('加载中禁止保存', await ev(`([...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent.trim()==='保存'))?.disabled === true`))
  await choose(seeded[1]); await sleep(700)
  check('迟到的 A 响应不能覆盖 B 表单', await ev(`document.querySelector('#api-sign-appid')?.value === 'app-B'`))
  // 读密钥的迟到响应也必须失效，不能落入另一个环境的编辑器。
  await choose(seeded[0]); await sleep(700)
  await ev(`document.querySelector('button[title^="显示密钥明文"]')?.click()`)
  await choose(seeded[1]); await sleep(700)
  check('切环境后迟到的密钥不显示、不残留', await ev(`document.querySelector('#api-sign-secret')?.value === '' && document.querySelector('#api-sign-secret')?.type === 'password'`))
  await ev(`window.fetch=window.envOriginalFetch`)
  await ev(`(()=>{const input=[...document.querySelectorAll('[role=dialog] input')].find(x=>x.value==='https://b.invalid');
    if(input){Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'https://b-updated.invalid');
      input.dispatchEvent(new Event('input',{bubbles:true}));}})()`)
  await sleep(100)
  await ev(`([...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent.trim()==='保存'))?.click()`)
  await sleep(500)
  const a = await api(`/vars?env=${seeded[0]}`), b = await api(`/vars?env=${seeded[1]}`)
  check('关闭环境后原用例管理节点恢复可见', await ev(`!!window.envCaseManager&&window.envCaseManager===document.querySelector('[data-testid=case-manager-dialog]')&&getComputedStyle(window.envCaseManager).display!=='none'`))
  check('编辑并保存 B 只更新 B，不覆盖 A', a.base[0]?.value === 'https://a.invalid' && b.base[0]?.value === 'https://b-updated.invalid')
  const response = await api(`/envs/${seeded[1]}/settings`, 'PUT', {
    sign: { enabled: false, appId: 'app-B', appSecret: '', nonce: '', mgId: '' }, vars: b })
  check('整套保存响应不含密钥明文', !JSON.stringify(response).includes('dummy-B') && !('appSecret' in response.sign))
  check('留空密钥的整套保存保留旧密钥', (await api(`/sign/secret?env=${seeded[1]}`)).appSecret === 'dummy-B')
} finally {
  await ev(`if(window.renameFetch) window.fetch=window.renameFetch`).catch(()=>{})
  if (originalDefault) await api('/envs/1','PUT',{name:originalDefault})
  if (boundGroup) await api(`/case-groups/${boundGroup.id}`,'DELETE')
  for (const id of seeded) await api(`/envs/${id}`, 'DELETE')
  ws.close()
}
console.log(`环境界面回归：${total - failures}/${total}，失败 ${failures}`)
process.exitCode = failures ? 1 : 0
