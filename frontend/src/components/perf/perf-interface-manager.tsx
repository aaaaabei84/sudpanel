import { useCallback, useEffect, useRef, useState } from 'react'
import { Settings2, Plus, Pencil, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { Checkbox } from '@/components/ui/checkbox'
import { confirmAction } from '@/lib/confirm-action'
import { perfInterfaces, interfaceRoles, type InterfaceState, type InterfaceSelection, type GroupBinding, type EnvironmentDetail, type CaseDraft, type InterfaceApi, type InterfaceRoles } from '@/lib/perf-interfaces'
import type { ApiCase, ApiVarItem, ApiVarSet } from '@/types'

const selectClass='h-9 w-full rounded-md border bg-background px-2 text-sm'
const textClass='w-full rounded-md border bg-background p-2 font-mono text-xs'
const groupKey=(id:number|null)=>id==null?'ungrouped':String(id)
const blankCase=(groupId:number):CaseDraft=>({name:'',method:'POST',url:'',headers:'{}',body:'{}',note:'',expectStatus:'200',expectCode:'0',timeoutMs:10000,insecure:false,enabled:true,groupId,asserts:null,options:null})
type NameEditor={ kind:'group'|'envGroup'; id:number|null; name:string }

function Variables({value,change,disabled}:{value:ApiVarSet;change:(v:ApiVarSet)=>void;disabled:boolean}) {
  const sections=[['base','地址变量'],['header','请求头变量'],['body','请求体变量']] as const
  function update(section:keyof ApiVarSet,index:number,patch:Partial<ApiVarItem>){
    change({...value,[section]:value[section].map((row,i)=>i===index?{...row,...patch}:row)})
  }
  return <div className="space-y-4">{sections.map(([key,label])=><div key={key} className="space-y-2">
    <div className="flex items-center justify-between"><span className="text-sm font-medium">{label}</span><Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={()=>change({...value,[key]:[...value[key],{name:'',value:''}]})}>添加变量</Button></div>
    {value[key].map((row,index)=><div key={index} className="flex items-center gap-2">
      <Input aria-label={label+'名称'+(index+1)} placeholder="变量名" value={row.name} disabled={disabled} onChange={e=>update(key,index,{name:e.target.value})}/>
      <Input aria-label={label+'值'+(index+1)} type={row.secret?'password':'text'} autoComplete="off" placeholder="变量值" value={row.value} disabled={disabled} onChange={e=>update(key,index,{value:e.target.value})}/>
      <label className="flex shrink-0 items-center gap-1 text-xs"><Checkbox checked={!!row.secret} disabled={disabled} onCheckedChange={v=>update(key,index,{secret:v===true})}/>保密</label>
      <Button size="icon" variant="ghost" disabled={disabled} aria-label={'移除'+label+(index+1)} onClick={()=>change({...value,[key]:value[key].filter((_,i)=>i!==index)})}><Trash2 className="size-4"/></Button>
    </div>)}
  </div>)}</div>
}

function GroupBindings({groupId,cases,disabled,save,api,roles}:{groupId:number;cases:ApiCase[];disabled:boolean;save:(group:number,binding:GroupBinding)=>Promise<void>;api:InterfaceApi;roles:InterfaceRoles}) {
  const [binding,setBinding]=useState<GroupBinding|null>(null),[error,setError]=useState('')
  useEffect(()=>{
    let current=true
    setBinding(null);setError('')
    api.groupBinding(groupId).then(value=>{if(current)setBinding(value)}).catch(e=>{if(current)setError(String(e))})
    return ()=>{current=false}
  },[groupId,cases,api])
  const available=cases.filter(c=>c.groupId===groupId&&c.enabled)
  return <div className="space-y-2 rounded-md border p-3">
    <p className="text-sm font-medium">该组请求绑定</p>
    {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
    {binding?<><div className="grid gap-2 sm:grid-cols-2">{roles.map(([key,label])=><label key={key} className="space-y-1 text-xs">{label}<NativeSelect className={selectClass} aria-label={'管理组内'+label+'用例'} disabled={disabled} value={binding[key]??''} onChange={e=>setBinding({...binding,[key]:Number(e.target.value)||null})}><option value="">选择组内用例</option>{available.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</NativeSelect></label>)}</div>
      <Button size="sm" disabled={disabled} onClick={()=>void save(groupId,binding)}>保存请求绑定</Button></>:!error&&<p className="text-xs text-muted-foreground">读取请求绑定…</p>}
  </div>
}

export function PerfInterfaceManager({active,locked,onCases,onSelectionSaved,onBusy,onReady,api=perfInterfaces,roles=interfaceRoles,optionalRoles=[],moduleName='性能测试',ariaPrefix='性能',testId='perf-interface-manager'}:{active:boolean;locked:boolean;onCases:(cases:ApiCase[])=>void;onSelectionSaved:()=>void;onBusy:(busy:boolean)=>void;onReady:(ready:boolean)=>void;api?:InterfaceApi;roles?:InterfaceRoles;optionalRoles?:readonly string[];moduleName?:string;ariaPrefix?:string;testId?:string}) {
  const [state,setState]=useState<InterfaceState|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false)
  const [open,setOpen]=useState(false),[tab,setTab]=useState<'cases'|'environments'>('cases')
  const [caseGroup,setCaseGroup]=useState<number|null>(null),[environmentGroup,setEnvironmentGroup]=useState<string>('all')
  const [naming,setNaming]=useState<NameEditor|null>(null)
  const [caseDraft,setCaseDraft]=useState<CaseDraft|null>(null),[envDraft,setEnvDraft]=useState<EnvironmentDetail|null>(null)
  const [newEnvName,setNewEnvName]=useState('')
  const sequence=useRef(0),owner=useRef(false),callbacks=useRef({onCases,onSelectionSaved,onBusy,onReady})
  callbacks.current={onCases,onSelectionSaved,onBusy,onReady}
  useEffect(()=>{callbacks.current.onBusy(busy)},[busy])
  useEffect(()=>{
    const s=state?.selection
    const ready=!!s && !!s.groupId && !!s.envId && !error && roles.filter(([key])=>!optionalRoles.includes(key)).every(([key])=>state!.cases.some(c=>c.id===s[key]&&c.groupId===s.groupId&&c.enabled))
    callbacks.current.onReady(ready)
  },[state,error,roles,optionalRoles])
  const refresh=useCallback(async()=>{
    const ticket=++sequence.current
    const next=await api.state()
    if(ticket!==sequence.current)return
    setState(next);callbacks.current.onCases(next.cases)
    setCaseGroup(old=>next.groups.some(g=>g.id===old)?old:next.selection.groupId??next.groups[0]?.id??null)
  },[api])
  useEffect(()=>{
    if(active)void refresh().catch(e=>setError(String(e)))
    return ()=>{sequence.current++}
  },[active,refresh])
  async function mutate(action:()=>Promise<unknown>,done?:()=>void){
    if(owner.current||locked)return
    owner.current=true;setBusy(true);setError('')
    try{await action();await refresh();done?.();callbacks.current.onSelectionSaved()}
    catch(e){setError((e as Error).message??String(e))}
    finally{owner.current=false;setBusy(false)}
  }
  async function select(patch:Partial<InterfaceSelection>){
    if(state)await mutate(()=>api.selection({...state.selection,...patch}))
  }
  async function remove(action:()=>Promise<unknown>,message:string){
    if(await confirmAction(message))await mutate(action)
  }
  async function editEnvironment(id:number){
    if(owner.current||locked)return
    owner.current=true;setBusy(true);setError('')
    try{setEnvDraft(await api.environment(id))}
    catch(e){setError(String(e))}
    finally{owner.current=false;setBusy(false)}
  }
  const disabled=busy||locked
  const selection=state?.selection
  const missingRoles = selection && state ? roles.filter(([key]) => !optionalRoles.includes(key) &&
    !state.cases.some(c => c.id === selection[key] && c.groupId === selection.groupId && c.enabled)) : []
  const groupedCases=state?.cases.filter(c=>c.groupId===caseGroup)??[]
  const envGroups=state?.envGroups??[]
  const envList=state?.environments.filter(e=>environmentGroup==='all'||groupKey(e.groupId)===environmentGroup)??[]
  const groupOptions=<><option value="ungrouped">未分组</option>{envGroups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}</>

  return <>
    <Card data-testid={testId}><CardHeader className="flex flex-row items-center justify-between gap-2"><CardTitle className="text-base">接口管理</CardTitle><Button variant="outline" size="sm" disabled={disabled||!state} onClick={()=>setOpen(true)}><Settings2 className="size-4"/>管理用例与环境</Button></CardHeader>
      <CardContent className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-sm">环境<NativeSelect className={selectClass} aria-label={ariaPrefix+'执行环境'} value={selection?.envId??''} disabled={disabled||!state} onChange={e=>void select({envId:Number(e.target.value)||null})}>
            <option value="">选择环境</option>
            {envGroups.map(group=><optgroup key={group.id} label={group.name}>{state?.environments.filter(env=>env.groupId===group.id).map(env=><option key={env.id} value={env.id}>{env.name}</option>)}</optgroup>)}
            {!!state?.environments.some(env=>env.groupId==null)&&<optgroup label="未分组">{state?.environments.filter(env=>env.groupId==null).map(env=><option key={env.id} value={env.id}>{env.name}</option>)}</optgroup>}
          </NativeSelect></label>
          <label className="space-y-1 text-sm">用例分组<NativeSelect className={selectClass} aria-label={ariaPrefix+'执行用例组'} value={selection?.groupId??''} disabled={disabled||!state} onChange={e=>void select({groupId:Number(e.target.value)||null,caseBatch:null,caseStart:null,caseEnd:null,caseClear:null,caseRunaway:null,...Object.fromEntries(roles.map(([key])=>[key,null]))})}><option value="">选择用例分组</option>{state?.groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}</NativeSelect></label>
        </div>
        <p className="text-xs text-muted-foreground">游戏标签参数优先于环境配置。</p>
        {api !== perfInterfaces && !!selection?.groupId && missingRoles.length > 0 && <p role="status" className="text-sm text-amber-500">本轮缺少已启用的请求绑定：{missingRoles.map(([,label]) => label).join('、')}。</p>}
        {error&&!open&&<p role="alert" className="text-sm text-destructive">{error}<Button size="sm" variant="ghost" disabled={disabled} onClick={()=>void refresh().then(()=>setError('')).catch(e=>setError(String(e)))}>重新读取</Button></p>}
      </CardContent>
    </Card>
    <Dialog open={open} onOpenChange={value=>{if(!busy)setOpen(value)}}><DialogContent className="max-h-[88dvh] overflow-y-auto sm:max-w-4xl"><DialogHeader><DialogTitle>{moduleName}接口管理</DialogTitle></DialogHeader>
      <div className="flex gap-2"><Button variant={tab==='cases'?'default':'outline'} onClick={()=>setTab('cases')}>用例分组</Button><Button variant={tab==='environments'?'default':'outline'} onClick={()=>setTab('environments')}>环境分组</Button></div>
      {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
      {tab==='cases'?<div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2"><NativeSelect aria-label={'管理'+ariaPrefix+'用例组'} className="h-9 min-w-48 rounded-md border bg-background px-2 text-sm" value={caseGroup??''} disabled={disabled} onChange={e=>setCaseGroup(Number(e.target.value)||null)}><option value="">选择用例组</option>{state?.groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}</NativeSelect>
          <Button size="sm" variant="outline" disabled={disabled} onClick={()=>setNaming({kind:'group',id:null,name:''})}><Plus className="size-4"/>新建分组</Button>
          <Button size="sm" variant="ghost" disabled={disabled||!caseGroup} onClick={()=>setNaming({kind:'group',id:caseGroup,name:state?.groups.find(g=>g.id===caseGroup)?.name??''})}>重命名</Button>
          <Button size="sm" variant="ghost" disabled={disabled||!caseGroup} onClick={()=>void remove(()=>api.deleteGroup(caseGroup!), '删除这个用例组？组内有用例时需先处理这些用例。')}>删除分组</Button>
          <Button size="sm" disabled={disabled||!caseGroup} onClick={()=>setCaseDraft(blankCase(caseGroup!))}>新建用例</Button>
        </div>
        {caseGroup!=null&&state&&<GroupBindings key={caseGroup} groupId={caseGroup} cases={state.cases} api={api} roles={roles} disabled={disabled} save={(group,binding)=>mutate(()=>api.saveGroupBinding(group,binding))}/>}
        <div className="space-y-2">{groupedCases.map(c=><div key={c.id} className="flex items-center justify-between gap-2 rounded-md border p-3"><div className="min-w-0"><p className="truncate text-sm font-medium">{c.name}{!c.enabled?' · 已停用':''}</p><p className="truncate font-mono text-xs text-muted-foreground">{c.method} {c.url||'待填写请求地址'}</p></div><div className="flex shrink-0 gap-1"><Button size="sm" variant="outline" disabled={disabled} onClick={()=>setCaseDraft({...c})}><Pencil className="size-3"/>编辑</Button><Button size="icon" variant="ghost" disabled={disabled} aria-label={'删除'+c.name} onClick={()=>void remove(()=>api.deleteCase(c.id),'删除'+moduleName+'用例「'+c.name+'」？')}><Trash2 className="size-4"/></Button></div></div>)}</div>
        {!groupedCases.length&&<p className="text-sm text-muted-foreground">本组暂无用例</p>}
      </div>:<div className="space-y-3">
        <div className="flex flex-wrap gap-2"><NativeSelect aria-label={'管理'+ariaPrefix+'环境分组'} className="h-9 min-w-48 rounded-md border bg-background px-2 text-sm" value={environmentGroup} disabled={disabled} onChange={e=>setEnvironmentGroup(e.target.value)}><option value="all">全部环境</option>{groupOptions}</NativeSelect>
          <Button size="sm" variant="outline" disabled={disabled} onClick={()=>setNaming({kind:'envGroup',id:null,name:''})}>新建分组</Button>
          <Button size="sm" variant="ghost" disabled={disabled||!/^\d+$/.test(environmentGroup)} onClick={()=>setNaming({kind:'envGroup',id:Number(environmentGroup),name:envGroups.find(g=>g.id===Number(environmentGroup))?.name??''})}>重命名</Button>
          <Button size="sm" variant="ghost" disabled={disabled||!/^\d+$/.test(environmentGroup)} onClick={()=>void remove(()=>api.deleteEnvGroup(Number(environmentGroup)),'删除环境分组？组内环境按服务端的引用保护处理。')}>删除分组</Button>
        </div>
        <form className="flex gap-2" onSubmit={e=>{e.preventDefault();if(newEnvName.trim())void mutate(()=>api.createEnvironment(newEnvName.trim(),/^\d+$/.test(environmentGroup)?Number(environmentGroup):null),()=>setNewEnvName(''))}}><Input aria-label="新环境名称" value={newEnvName} disabled={disabled} placeholder="新环境名称" onChange={e=>setNewEnvName(e.target.value)}/><Button disabled={disabled||!newEnvName.trim()}>新建环境</Button></form>
        {envList.map(env=><div key={env.id} className="flex items-center justify-between gap-2 rounded-md border p-3"><div><p className="text-sm font-medium">{env.name}{env.isDefault?' · 默认':''}</p><p className="text-xs text-muted-foreground">{envGroups.find(g=>g.id===env.groupId)?.name??'未分组'}</p></div><div className="flex gap-1"><Button size="sm" variant="outline" disabled={disabled} onClick={()=>void editEnvironment(env.id)}>配置环境</Button><Button size="icon" variant="ghost" aria-label={'删除环境'+env.name} disabled={disabled||env.isDefault} onClick={()=>void remove(()=>api.deleteEnvironment(env.id),'删除'+moduleName+'环境「'+env.name+'」？')}><Trash2 className="size-4"/></Button></div></div>)}
      </div>}
    </DialogContent></Dialog>
    <Dialog open={naming!=null} onOpenChange={value=>{if(!value&&!busy)setNaming(null)}}><DialogContent><DialogHeader><DialogTitle>{naming?.id?'修改分组名称':'新建分组'}</DialogTitle></DialogHeader>
      <Input aria-label="分组名称" value={naming?.name??''} disabled={disabled} onChange={e=>setNaming(v=>v?{...v,name:e.target.value}:v)}/>
      <DialogFooter><Button variant="outline" disabled={busy} onClick={()=>setNaming(null)}>取消</Button><Button disabled={disabled||!naming?.name.trim()} onClick={()=>{if(!naming)return;const n=naming;void mutate(()=>n.kind==='group'?(n.id?api.renameGroup(state!.groups.find(g=>g.id===n.id)!,n.name.trim()):api.createGroup(n.name.trim())):(n.id?api.renameEnvGroup(n.id,n.name.trim()):api.createEnvGroup(n.name.trim())),()=>setNaming(null))}}>保存</Button></DialogFooter>
    </DialogContent></Dialog>
    <Dialog open={caseDraft!=null} onOpenChange={value=>{if(!value&&!busy)setCaseDraft(null)}}><DialogContent className="max-h-[88dvh] overflow-y-auto sm:max-w-2xl"><DialogHeader><DialogTitle>{caseDraft?.id?'编辑':'新建'}{ariaPrefix}用例</DialogTitle></DialogHeader>
      {caseDraft&&<div className="space-y-3"><label className="grid gap-1 text-sm">名称<Input value={caseDraft.name} disabled={disabled} onChange={e=>setCaseDraft({...caseDraft,name:e.target.value})}/></label>
        <label className="grid gap-1 text-sm">用例组<NativeSelect className={selectClass} value={caseDraft.groupId??''} disabled={disabled} onChange={e=>setCaseDraft({...caseDraft,groupId:Number(e.target.value)||null})}>{state?.groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}</NativeSelect></label>
        <div className="flex gap-2"><NativeSelect aria-label="请求方法" className="h-9 rounded-md border bg-background px-2" value={caseDraft.method} disabled={disabled} onChange={e=>setCaseDraft({...caseDraft,method:e.target.value})}>{['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].map(m=><option key={m}>{m}</option>)}</NativeSelect><Input aria-label="请求地址" value={caseDraft.url} disabled={disabled} placeholder="请求地址，可引用环境变量" onChange={e=>setCaseDraft({...caseDraft,url:e.target.value})}/></div>
        {(['headers','body'] as const).map(key=><label className="grid gap-1 text-sm" key={key}>{key==='headers'?'请求头 JSON':'请求体'}<textarea className={textClass} rows={key==='body'?7:3} value={caseDraft[key]??''} disabled={disabled} onChange={e=>setCaseDraft({...caseDraft,[key]:e.target.value})}/></label>)}
        <div className="grid grid-cols-3 gap-2">{(['expectStatus','expectCode','timeoutMs'] as const).map(key=><label className="grid gap-1 text-sm" key={key}>{{expectStatus:'HTTP 状态码',expectCode:'业务响应码',timeoutMs:'超时毫秒'}[key]}<Input value={caseDraft[key]??''} disabled={disabled} onChange={e=>setCaseDraft({...caseDraft,[key]:key==='timeoutMs'?Number(e.target.value)||null:e.target.value})}/></label>)}</div>
        <details><summary className="cursor-pointer text-sm">响应断言（可选）</summary><textarea className={textClass+' mt-2'} rows={4} value={caseDraft.asserts??''} disabled={disabled} placeholder="断言规则 JSON 数组" onChange={e=>setCaseDraft({...caseDraft,asserts:e.target.value})}/></details>
        <div className="flex flex-wrap gap-4 text-sm"><label className="flex items-center gap-2"><Checkbox disabled={disabled} checked={caseDraft.enabled} onCheckedChange={v=>setCaseDraft({...caseDraft,enabled:v===true})}/>启用用例</label><label className="flex items-center gap-2"><Checkbox disabled={disabled} checked={caseDraft.insecure} onCheckedChange={v=>setCaseDraft({...caseDraft,insecure:v===true})}/>允许自签名证书</label></div>
      </div>}
      {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter><Button variant="outline" disabled={busy} onClick={()=>setCaseDraft(null)}>取消</Button><Button disabled={disabled||!caseDraft?.name.trim()||!caseDraft?.url.trim()||!caseDraft?.groupId} onClick={()=>{if(caseDraft)void mutate(()=>api.saveCase(caseDraft),()=>setCaseDraft(null))}}>保存用例</Button></DialogFooter>
    </DialogContent></Dialog>
    <Dialog open={envDraft!=null} onOpenChange={value=>{if(!value&&!busy)setEnvDraft(null)}}><DialogContent className="max-h-[88dvh] overflow-y-auto sm:max-w-3xl"><DialogHeader><DialogTitle>配置{moduleName}环境</DialogTitle></DialogHeader>
      {envDraft&&<div className="space-y-4"><div className="grid gap-2 sm:grid-cols-2"><label className="grid gap-1 text-sm">名称<Input disabled={disabled} value={envDraft.name} onChange={e=>setEnvDraft({...envDraft,name:e.target.value})}/></label><label className="grid gap-1 text-sm">环境分组<NativeSelect className={selectClass} disabled={disabled} value={groupKey(envDraft.groupId)} onChange={e=>setEnvDraft({...envDraft,groupId:e.target.value==='ungrouped'?null:Number(e.target.value)})}>{groupOptions}</NativeSelect></label></div>
        <Variables value={envDraft.variables} disabled={disabled} change={variables=>setEnvDraft({...envDraft,variables})}/>
        <label className="flex items-center gap-2 text-sm"><Checkbox disabled={disabled} checked={envDraft.sign.enabled} onCheckedChange={v=>setEnvDraft({...envDraft,sign:{...envDraft.sign,enabled:v===true}})}/>启用签名</label>
        {envDraft.sign.enabled&&<div className="grid gap-2 sm:grid-cols-2">{(['appId','nonce','mgId'] as const).map(key=><label className="grid gap-1 text-sm" key={key}>{{appId:'app_id',nonce:'nonce',mgId:'默认 mg_id'}[key]}<Input disabled={disabled} value={envDraft.sign[key]??''} onChange={e=>setEnvDraft({...envDraft,sign:{...envDraft.sign,[key]:e.target.value}})}/></label>)}<label className="grid gap-1 text-sm">app_secret<Input disabled={disabled} type="password" autoComplete="new-password" placeholder={envDraft.sign.hasSecret?'已保存，输入可替换':'填写签名密钥'} value={envDraft.sign.appSecret??''} onChange={e=>setEnvDraft({...envDraft,sign:{...envDraft.sign,appSecret:e.target.value||null}})}/></label></div>}
      </div>}
      {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter><Button variant="outline" disabled={busy} onClick={()=>setEnvDraft(null)}>取消</Button><Button disabled={disabled||!envDraft?.name.trim()} onClick={()=>{if(envDraft)void mutate(()=>api.saveEnvironment(envDraft),()=>setEnvDraft(null))}}>保存环境</Button></DialogFooter>
    </DialogContent></Dialog>
  </>
}
