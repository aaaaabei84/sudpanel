import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { req } from '@/lib/api'

type Selector={resourceId: string|null; text:string|null; className:string|null}
interface Node extends Selector { checked:boolean|null; selected:boolean|null; enabled:boolean|null; bounds:number[]|null }
interface Page {pkg:string; window:string; layout:{model:string; width:number; height:number; rotation:number};controls:Node[]}
interface Result { id:string;status:string; uiStatus?:string;source?:string;message?:string; files?:string[];
  before?:Node;after?:Node; timing?:{state:string;early:number;onTime:number;late:number;offsetsUs:number[];note:string} }
const path='/api/logcat/actions'
const states:Record<string,string>={PASS:'通过',SKIPPED:'仅核对日志',FAIL:'失败',UNKNOWN:'证据不足',NOT_FOUND:'未找到核对目标',LOCATOR_NOT_FOUND:'点击目标定位失败',AMBIGUOUS:'定位到多个控件',MISMATCH:'状态不符',EARLY:'提前',LATE:'迟到',MISSING:'缺失',COUNT_MISMATCH:'次数不符',RUNNING:'处理中'}
const cls='h-8 min-w-0 rounded-md border bg-background px-2 text-sm'
const json=(body:unknown)=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
type LayoutBinding={serial:string;window:string;layout:Page['layout'];x:number;y:number}
const defaults={rid:'',text:'',klass:'',index:'',postRid:'',postText:'',postClass:'',postIndex:'',attr:'exists',value:'true',keyword:'',regex:'',count:'1',beforeMs:'1000',windowMs:'',lateMs:'1000',binding:null as LayoutBinding|null}
type Form=typeof defaults
const savedKey='sudpanel.logcat.action.v1'
function readForm():Form{try{return {...defaults,...JSON.parse(localStorage.getItem(savedKey)??'{}')}}catch{return defaults}}
function ActionForm({device}:{device:string}){
  const [page,setPage]=useState<Page|null>(null),[form,setForm]=useState<Form>(readForm)
  const [choice,setChoice]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('')
  const [result,setResult]=useState<Result|null>(null),[notice,setNotice]=useState('')
  const key='sudpanel.logcat.last-action.'+device
  function field(k:Exclude<keyof Form,'binding'>,label:string,placeholder=''){
    return <label className="grid gap-1 text-xs">{label}<Input aria-label={label} className="h-8" value={form[k]} placeholder={placeholder}
      onChange={e=>setForm(f=>({...f,[k]:e.target.value,...(['rid','text','klass','index'].includes(k)?{binding:null}:{})}))}/></label>
  }
  async function inspect(){
    setBusy(true);setError('');setPage(null);setChoice('')
    try{setPage(await req<Page>(path+'/inspect',json({device})))}catch(e){setError(String(e))}finally{setBusy(false)}
  }
  function choose(v:string){
    setChoice(v);if(!page||v==='')return
    const node=page.controls[Number(v)]
    const uniqueId=node.resourceId && page.controls.filter(n=>n.resourceId===node.resourceId).length===1
    const same=page.controls.filter(n=>n.resourceId===node.resourceId && n.text===node.text && n.className===node.className)
    setForm(f=>({...f,rid:node.resourceId??'',text:uniqueId?'':node.text??'',klass:uniqueId?'':node.className??'',index:!uniqueId&&same.length>1?String(same.indexOf(node)+1):'',binding:null}))
  }
  async function previous(){
    const id=localStorage.getItem(key);if(!id){setError('此设备尚无本机操作记录');return}
    setBusy(true);setError('');try{setResult(await req<Result>(path+'/'+id))}catch(e){setError(String(e))}finally{setBusy(false)}
  }
  async function execute(){
    if(!page||busy)return
    const target={selector:{resourceId:form.rid.trim()||null,text:form.text||null,className:form.klass.trim()||null},index:form.index?Number(form.index):null}
    const post=form.postRid||form.postText||form.postClass?{selector:{resourceId:form.postRid.trim()||null,text:form.postText||null,className:form.postClass.trim()||null},index:form.postIndex?Number(form.postIndex):null}:target
    const id=crypto.randomUUID();setBusy(true);setError('');setResult(null);localStorage.setItem(key,id)
    try{setResult(await req<Result>(path,json({id,device,pkg:page.pkg,target,fallback:form.binding,expect:form.attr==='none'?null:{target:post,attribute:form.attr,value:form.value},
      logRule:form.keyword.trim()?{keyword:form.keyword,regex:form.regex,expected:Number(form.count),beforeMs:Number(form.beforeMs),windowMs:Number(form.windowMs),lateMs:Number(form.lateMs)}:null}),{timeoutMs:145000}))}
    catch(e){setError(String(e)+'。响应未知时先查看上次结果。')}finally{setBusy(false)}
  }
  const selected=page && choice!==''?page.controls[Number(choice)]:null
  return <div className="space-y-3 text-sm"><Button disabled={busy} onClick={()=>void inspect()}>读取当前界面</Button>
    {page && <><p className="break-all text-xs">{page.window}</p><NativeSelect aria-label="选择当前界面的控件" className={cls+' w-full'} value={choice} onChange={e=>choose(e.target.value)}>
      <option value="">选取控件或填写条件</option>{page.controls.map((n,i)=><option key={i} value={i}>{n.text||n.resourceId||n.className} · {i+1}</option>)}</NativeSelect></>}
    <div className="grid grid-cols-2 gap-2">{field('rid','控件 resource-id')}{field('text','控件文本')}{field('klass','控件 class')}{field('index','同条件第几个（从 1 起）','唯一时留空')}</div>
    <div className="flex flex-wrap items-center gap-2"><Button variant="outline" size="sm" disabled={busy||!selected?.bounds||!page} onClick={()=>{
      if(selected?.bounds && page){const [x,y,r,b]=selected.bounds;setForm(f=>({...f,binding:{serial:device,window:page.window,layout:page.layout,x:Math.floor((x+r)/2),y:Math.floor((y+b)/2)}}))}
    }}>记录此控件的位置作兜底</Button>{form.binding && <Button variant="ghost" size="sm" onClick={()=>setForm(f=>({...f,binding:null}))}>取消坐标兜底</Button>}</div>
    <details><summary>点击后核对另一个控件</summary><div className="mt-2 grid grid-cols-2 gap-2">{field('postRid','核对目标 resource-id')}{field('postText','核对目标文本')}{field('postClass','核对目标 class')}{field('postIndex','核对目标序号')}</div></details>
    <div className="flex flex-wrap items-end gap-2"><label className="grid gap-1 text-xs">点击后核对<NativeSelect className={cls} value={form.attr} onChange={e=>{const attr=e.target.value;setForm(f=>({...f,attr,value:['checked','selected','enabled'].includes(attr)?'true':''}))}}>
      {Object.entries({none:'仅核对日志',exists:'出现',absent:'消失',checked:'勾选态',selected:'选中态',enabled:'可用态',text:'文本',bounds:'边界'}).map(([k,v])=><option key={k} value={k}>{v}</option>)}</NativeSelect></label>
      {!['exists','absent','none'].includes(form.attr) && (['checked','selected','enabled'].includes(form.attr)?<NativeSelect className={cls} aria-label="期望状态" value={form.value} onChange={e=>setForm(f=>({...f,value:e.target.value}))}><option value="true">是</option><option value="false">否</option><option value="toggle">与操作前相反</option></NativeSelect>:field('value','期望值',form.attr==='bounds'?'[x1,y1,x2,y2]':''))}</div>
    <details open={form.keyword?true:undefined}><summary>同时检查日志时序</summary>
      <div className="mt-2 grid grid-cols-2 gap-2">{field('keyword','事件关键字','留空只核对界面')}{field('regex','附加正则（可选）')}{field('count','期望次数')}{field('beforeMs','提前观察（毫秒）')}{field('windowMs','动作后有效窗口（毫秒）','按实测填写')}{field('lateMs','迟到观察（毫秒）')}</div></details>
    <div className="flex flex-wrap gap-2"><Button disabled={busy||!page||!(form.rid||form.text||form.klass)} onClick={()=>void execute()}>点击一次并核对</Button>
      <Button disabled={busy} variant="outline" onClick={()=>{localStorage.setItem(savedKey,JSON.stringify(form));setNotice('已保存本机规则')}}>保存规则</Button>
      <Button disabled={busy} variant="outline" onClick={()=>void previous()}>查看上次结果</Button></div>
    {busy&&<p role="status">正在读取设备或等待观察窗口结束…</p>}{error&&<p role="alert">{error}</p>}{notice&&<p>{notice}</p>}
    {result&&<div className="space-y-1 rounded-md border p-2"><strong>{states[result.status]??result.status}</strong> {result.source} {result.message}
      {result.uiStatus&&<p>界面 · {states[result.uiStatus]??result.uiStatus}</p>}
      {result.timing&&<p>日志 · {states[result.timing.state]} · 提前 {result.timing.early} 次，窗口内 {result.timing.onTime} 次，迟到 {result.timing.late} 次。{result.timing.note} {result.timing.offsetsUs.map(v=>(v/1000).toFixed(1)+'ms').join('、')}</p>}
      {result.before&&<p className="break-all text-xs">操作前 · {JSON.stringify(result.before)}</p>}{result.after&&<p className="break-all text-xs">操作后 · {JSON.stringify(result.after)}</p>}
      <div className="flex gap-3">{result.files?.map(n=><a key={n} href={path+'/'+result.id+'/files/'+n} className="text-primary underline">{n}</a>)}</div></div>}
  </div>
}
export function LogcatAction({device}:{device?:string|null}){
  const [open,setOpen]=useState(false)
  return <><Button size="sm" variant="outline" disabled={!device} onClick={()=>setOpen(true)}>模拟点击与断言</Button>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent className="max-h-[88dvh] overflow-y-auto sm:max-w-2xl"><DialogHeader><DialogTitle>模拟点击与断言</DialogTitle></DialogHeader>
      {device&&<ActionForm key={device} device={device}/>}</DialogContent></Dialog></>
}
