import { useEffect, useRef, useState, type PointerEvent, type KeyboardEvent } from 'react'
import { Button } from '@/components/ui/button'
import { visibilityApi, type CalibrationCapture, type CalibrationView, type CalibrationRole } from '@/lib/visibility-api'

const names:Record<CalibrationRole,string>={settings:'大厅设置',gameSettings:'对局内设置'}
type Point={x:number;y:number}
export function VisibilityCalibration({gameId,device,locked,onBusy}:{gameId:number;device:string|null;locked:boolean;onBusy:(busy:boolean)=>void}){
  const [status,setStatus]=useState<CalibrationView|null>(null),[capture,setCapture]=useState<CalibrationCapture|null>(null)
  const [point,setPoint]=useState<Point|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('')
  const generation=useRef(0),running=useRef(false),busyCallback=useRef(onBusy)
  busyCallback.current=onBusy
  useEffect(()=>{
    const id=++generation.current
    setCapture(null);setPoint(null);setError('');setNotice('');setStatus(null);setBusy(false)
    void visibilityApi.calibration(gameId).then(s=>{if(generation.current===id)setStatus(s)}).catch(e=>{if(generation.current===id)setError(e.message)})
    return()=>{++generation.current;if(running.current){running.current=false;busyCallback.current(false)}}
  },[gameId,device])
  async function perform(action:()=>Promise<void>){
    if(locked||running.current)return
    const id=generation.current;running.current=true;setBusy(true);onBusy(true);setError('');setNotice('')
    try{await action()}catch(e){if(generation.current===id)setError((e as Error).message)}
    finally{if(generation.current===id){running.current=false;setBusy(false);busyCallback.current(false)}}
  }
  function read(role:CalibrationRole){
    if(!device)return
    const id=generation.current
    void perform(async()=>{
      setCapture(null);setPoint(null)
      const image=await visibilityApi.captureCalibration(gameId,device,role)
      if(generation.current!==id)return
      setCapture(image);setPoint(image.point??null);setNotice('在截图上点击设置按钮中心，再试点或保存。')
    })
  }
  function pick(e:PointerEvent<HTMLImageElement>){
    if(!capture||busy||locked||e.button!==0)return
    const r=e.currentTarget.getBoundingClientRect()
    setPoint({x:Math.min(capture.width-1,Math.max(0,Math.floor((e.clientX-r.left)*capture.width/r.width))),
      y:Math.min(capture.height-1,Math.max(0,Math.floor((e.clientY-r.top)*capture.height/r.height)))})
    setNotice('已选点，尚未保存。')
  }
  function move(e:KeyboardEvent<HTMLDivElement>){
    if(!capture||busy||locked||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key))return
    e.preventDefault()
    const p=point??{x:Math.floor(capture.width/2),y:Math.floor(capture.height/2)},step=e.shiftKey?10:1
    setPoint({x:Math.max(0,Math.min(capture.width-1,p.x+(e.key==='ArrowRight'?step:e.key==='ArrowLeft'?-step:0))),
      y:Math.max(0,Math.min(capture.height-1,p.y+(e.key==='ArrowDown'?step:e.key==='ArrowUp'?-step:0)))})
    setNotice('已调整选点，尚未保存。')
  }
  function tryPoint(){
    if(!capture||!point)return
    const id=generation.current
    void perform(async()=>{await visibilityApi.tryCalibration(capture.id,point);if(generation.current===id)setNotice('已发送一次点击，请看手机确认是否打开设置。试点不会保存坐标。')})
  }
  function save(){
    if(!capture||!point)return
    const id=generation.current,role=capture.role
    void perform(async()=>{
      const saved=await visibilityApi.saveCalibration(capture.id,point)
      if(generation.current!==id)return
      setStatus(saved);setCapture(null);setPoint(null);setNotice(names[role]+'位置已保存，其它入口保持。')
    })
  }
  return <section className="space-y-3 border-t pt-3" data-testid="visibility-calibration">
    <div><p className="font-medium">设置按钮位置</p><p className="text-xs text-muted-foreground">先在手机进入当前游戏的大厅或对局，再读取对应截图。两个入口分别保存，每个游戏独立使用。</p></div>
    <div className="grid gap-2 sm:grid-cols-2">{(['settings','gameSettings']as const).map(role=><div key={role} className="space-y-1">
      <Button type="button" variant="outline" className="w-full" disabled={locked||busy||!device} onClick={()=>read(role)}>{names[role]} · 读取截图</Button>
      <p className="text-xs text-muted-foreground">{status?.points[role]?'已标定 · '+status.points[role]!.x+', '+status.points[role]!.y:'尚未标定'}</p>
    </div>)}</div>
    {!device&&<p className="text-xs text-muted-foreground">请先在侧栏选择手机。</p>}
    {busy&&<p className="text-xs" role="status">正在处理，请稍候…</p>}
    {capture&&<div className="space-y-2">
      <p className="text-sm font-medium">{names[capture.role]} · 点击截图选点</p>
      <div className="relative mx-auto w-fit max-w-full outline-offset-2 focus-visible:outline-2 focus-visible:outline-primary" tabIndex={0} onKeyDown={move} aria-label="设置坐标截图，点击选点或用方向键微调">
        <img src={capture.image} alt={names[capture.role]+'手机截图'} draggable={false} onPointerDown={pick} className="block h-auto max-h-[48vh] w-auto max-w-full cursor-crosshair select-none" data-testid="calibration-image"/>
        {point&&<span aria-hidden="true" className="pointer-events-none absolute size-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-blue-500 bg-blue-500/20 ring-2 ring-white" style={{left:((point.x+.5)/capture.width*100)+'%',top:((point.y+.5)/capture.height*100)+'%'}}/>}
      </div>
      <p className="text-xs text-muted-foreground">{capture.width} × {capture.height} · {point?'已选 '+point.x+', '+point.y:'尚未选点'}。方向键微调1像素，Shift加方向键10像素。</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={locked||busy||!point} onClick={tryPoint}>试点一次</Button>
        <Button type="button" disabled={locked||busy||!point} onClick={save}>保存{names[capture.role]}标定</Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={()=>{setCapture(null);setPoint(null);setNotice('已放弃本次选点，原标定保持。')}}>取消本次标定</Button>
      </div>
    </div>}
    {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
    {notice&&<p role="status" className="text-xs text-muted-foreground">{notice}</p>}
  </section>
}
