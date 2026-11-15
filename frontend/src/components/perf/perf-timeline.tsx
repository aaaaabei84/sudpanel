import { useEffect, useMemo, useState } from 'react'
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { req } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { NativeSelect } from '@/components/ui/native-select'

type Point = { t: number; phase: string; count: number; period?: number; segment?: string; pid?: number; birth?: number } & Record<string, number | string | null | undefined>
interface Event { t: number; loop: number; kind: string; message: string; detail: string | null }
interface View { range: { firstMs: number | null; lastMs: number | null }; points: Point[]; events: Event[] }
interface Proof { highSince: number; captureFrom: number; captureUntil: number; status: string; frames: number; threshold: number; notice: string; top: { tid: number; name: string; processSharePct: number | null }[] }
const minuteMs=60000, hourMs=3600000
const time=(n: number)=>new Date(n).toLocaleTimeString('zh-CN', { hour12:false })
const fullTime=(n: number)=>new Date(n).toLocaleString('zh-CN', { hour12:false })
const metricOptions: Record<string,string>={pss:'PSS 总内存',rss:'RSS',java_heap:'Java 堆',native_heap:'Native 堆',graphics:'图形',code_mem:'代码与资源',private_other:'私有其它',system_mem:'系统',threads:'线程数',net:'连接数'}
const selectClass='h-8 rounded-md border bg-background px-2 text-sm'
function ThreadProof({ event }: { event: Event }) {
  let proof: Proof
  try { proof=JSON.parse(event.detail ?? ''); if (!Array.isArray(proof.top)) throw Error() }
  catch { return <p role="alert">这段线程证据格式异常</p> }
  return <div className="space-y-1 rounded-md border p-2 text-xs">
    <b>CPU 持续高于 {proof.threshold}% · 第 {event.loop} 圈</b>
    <p>超限开始 {fullTime(proof.highSince)} · 取证 {time(proof.captureFrom)}–{time(proof.captureUntil)} · {proof.frames} 帧 · {proof.status==='CAPTURED'?'已采齐':proof.status==='PARTIAL'?'部分采集':'未取得有效区间'}</p>
    {proof.top.map(t=><p key={t.tid}>{t.name}（TID {t.tid}） · 占进程 CPU {t.processSharePct?.toFixed(1) ?? '未知'}%</p>)}
    {proof.notice && <p>{proof.notice}</p>}
  </div>
}
export function PerfTimeline({run,game,active}: {run:number; game:number; active:boolean}) {
  const [hour,setHour]=useState<number|null>(null), [minute,setMinute]=useState<number|null>(null)
  const [metric,setMetric]=useState('pss'), [version,setVersion]=useState(0)
  const [view,setView]=useState<View|null>(null),[bounds,setBounds]=useState<View['range']|null>(null)
  const [error,setError]=useState(''),[loading,setLoading]=useState(false)
  const [custom,setCustom]=useState<{from:number;until:number}|null>(null)
  const [startText,setStartText]=useState(''),[endText,setEndText]=useState('')
  const [showEvents,setShowEvents]=useState(false),[eventPage,setEventPage]=useState(0)
  const from=minute ?? hour ?? custom?.from ?? null, span=minute!=null?minuteMs:hour!=null?hourMs:custom?custom.until-custom.from:hourMs
  const path='/api/perf/runs/'+run+'/games/'+game+'/timeline'
  useEffect(()=>{
    if(!active)return
    const ac=new AbortController()
    setLoading(true);setError('');setView(null);setEventPage(0)
    const params=from==null?'':'?from='+from+'&until='+(from+span)+'&raw='+(minute!=null)
    void req<View>(path+params,undefined,{signal:ac.signal}).then(v=>{if(!ac.signal.aborted){setView(v);setBounds(v.range)}})
      .catch(e=>{if(!ac.signal.aborted)setError(String(e))}).finally(()=>{if(!ac.signal.aborted)setLoading(false)})
    return ()=>ac.abort()
  },[active,from,minute,path,span,version])
  const hours=useMemo(()=>{
    if(bounds?.firstMs==null || bounds?.lastMs==null)return []
    const first=new Date(bounds.firstMs);first.setMinutes(0,0,0)
    const all:number[]=[]
    for(let t=first.getTime();t<=bounds.lastMs && all.length<10000;t+=hourMs)all.push(t)
    return all
  },[bounds])
  const data=useMemo(()=>{
    if(!view)return []
    const out:Record<string,number|string|null>[]=[]
    let prev:Point|undefined, cut=0
    const cuts=view.events.filter(e=>['GAP','BREAK','END'].includes(e.kind)).map(e=>e.t)
    const divider=['threads','net'].includes(metric)?1:1024
    const value=(p:Point,k:string,scale:number)=>typeof p[k]==='number'?Math.round((p[k] as number)/scale*100)/100:null
    for(const p of view.points){
      let boundary=false
      while(cut<cuts.length && cuts[cut] <= (typeof p.last==='number'?p.last:p.t)){if(prev && cuts[cut]>prev.t)boundary=true;cut++}
      if(prev && (boundary || p.segment!==prev.segment || p.birth!==prev.birth || p.pid!==prev.pid ||
        p.t-prev.t>(minute!=null?Math.max(1000,Number(p.period||5000)*2.5):minuteMs)))out.push({t:Math.max(prev.t,p.t-1),cpu:null,mem:null})
      out.push({t:p.t,count:p.count,phase:p.phase,cpu:value(p,'cpu',1),cpuPeak:value(p,'cpu_peak',1),mem:value(p,metric,divider),memPeak:value(p,metric+'_peak',divider)})
      prev=p
    }
    return out
  },[view,metric,minute])
  const chart=(kind:'cpu'|'mem',label:string,color:string)=><div className="h-48">
    <ResponsiveContainer width="100%" height="100%"><LineChart data={data} syncId={'whole-game-'+run+'-'+game}>
      <CartesianGrid strokeDasharray="3 3" opacity={0.2}/><XAxis dataKey="t" type="number" domain={['dataMin','dataMax']} tickFormatter={time} fontSize={10}/><YAxis width={48} fontSize={10}/>
      <Tooltip labelFormatter={(n,items)=>{const ms=Number(n),row=items[0]?.payload
        const elapsed=Math.max(0,Math.floor((ms-(bounds?.firstMs??ms))/1000))
        return fullTime(ms)+(minute!=null?'.'+String(ms%1000).padStart(3,'0'):'')+' · 开始后 '+Math.floor(elapsed/60)+'分'+elapsed%60+'秒'+(row?.count?' · '+row.count+' 点 · '+row.phase:'')
      }}/><Legend/>
      <Line name={label+(minute==null?' 均值':'')} type="linear" dataKey={kind} stroke={color} dot={data.length<3} isAnimationActive={false} connectNulls={false}/>
      {minute==null && <Line name={label+' 峰值'} type="linear" dataKey={kind+'Peak'} stroke={color} strokeDasharray="4 3" dot={false} isAnimationActive={false} connectNulls={false}/>}
    </LineChart></ResponsiveContainer></div>
  return <section className="space-y-3 rounded-xl border p-3" data-testid="perf-game-timeline">
    <div className="flex flex-wrap items-center gap-2"><h3 className="font-semibold">整场性能曲线</h3>
      <NativeSelect aria-label="查看小时" className={selectClass} value={hour ?? ''} onChange={e=>{setCustom(null);setHour(e.target.value===''?null:Number(e.target.value));setMinute(null)}}>
        <option value="">整场 · 按分钟</option>{hours.map(t=><option key={t} value={t}>{fullTime(t)} 起一小时</option>)}</NativeSelect>
      {hour!=null && <NativeSelect aria-label="查看分钟内原始点" className={selectClass} value={minute ?? ''} onChange={e=>setMinute(e.target.value===''?null:Number(e.target.value))}>
        <option value="">该小时 · 分钟均值和峰值</option>{Array.from({length:60},(_,i)=>hour+i*minuteMs).filter(t=>bounds?.lastMs!=null && t<=bounds.lastMs && t+minuteMs>(bounds.firstMs??0)).map(t=><option key={t} value={t}>{time(t)} · 原始采样</option>)}</NativeSelect>}
      <NativeSelect aria-label="对照指标" className={selectClass} value={metric} onChange={e=>setMetric(e.target.value)}>{Object.entries(metricOptions).map(([k,v])=><option key={k} value={k}>{v}</option>)}</NativeSelect>
      <Button size="sm" variant="outline" disabled={loading} onClick={()=>setVersion(v=>v+1)}>刷新曲线</Button>
      <a className="text-xs text-primary underline" href={path+'/samples.csv'}>导出整场采样</a></div>
    <details><summary className="cursor-pointer text-xs">自选时间范围{custom?' · '+fullTime(custom.from)+' 至 '+fullTime(custom.until):''}</summary>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs"><label>从 <input type="datetime-local" className={selectClass} value={startText} onChange={e=>setStartText(e.target.value)}/></label>
      <label>至 <input type="datetime-local" className={selectClass} value={endText} onChange={e=>setEndText(e.target.value)}/></label>
      <Button size="sm" variant="outline" onClick={()=>{const a=Date.parse(startText),b=Date.parse(endText);if(!Number.isFinite(a)||!Number.isFinite(b)||b<=a||b-a>31*86400000){setError('请选择起止时间，范围最多31天');return}setHour(null);setMinute(null);setCustom({from:a,until:b})}}>查看时段</Button>
      {custom&&<Button size="sm" variant="ghost" onClick={()=>setCustom(null)}>返回整场</Button>}</div></details>
    {error && <p role="alert">{error}</p>}{loading && <p>读取曲线中…</p>}
    {view && (view.points.length ? <>{chart('cpu','CPU 整机 %','#ef4444')}{chart('mem',metricOptions[metric]+(['net','threads'].includes(metric)?'':' MiB'),'#38bdf8')}</>:<p className="text-xs text-muted-foreground">所选时段没有采样点。</p>)}
    {view?.events.filter(e=>e.kind==='HOT_CPU').map((e,i)=><ThreadProof event={e} key={i}/>)}
    {!!view?.events.length && <details onToggle={e=>setShowEvents(e.currentTarget.open)}><summary className="cursor-pointer text-sm">阶段与采样事件（{view.events.length}）</summary><div className="max-h-44 overflow-y-auto text-xs">{showEvents && view.events.slice(eventPage*100,(eventPage+1)*100).map((e,i)=><p key={i}>{fullTime(e.t)} · 第 {e.loop} 圈 · {e.message}</p>)}</div>{view.events.length>100&&<div><Button size="sm" variant="outline" disabled={!eventPage} onClick={()=>setEventPage(n=>n-1)}>前100条</Button><Button size="sm" variant="outline" disabled={(eventPage+1)*100>=view.events.length} onClick={()=>setEventPage(n=>n+1)}>后100条</Button></div>}</details>}
  </section>
}
