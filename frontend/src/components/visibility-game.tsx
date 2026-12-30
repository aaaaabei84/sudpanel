import { useState } from 'react'
import { VisibilityCalibration } from '@/components/visibility-calibration'
import { Button } from '@/components/ui/button'
import { GameListCard } from '@/components/game-list-card'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { visibilityApi, type SceneSetup, type VisibilityGame, type VisibilityGameSettings, type VisibilityOptions } from '@/lib/visibility-api'

export const emptyScene:SceneSetup={envId:null,roomId:'',peerUid:'',prepare:[],settle:[],cleanup:null,verifyCleanup:null,confirmed:false}
type GameDraft={ [Key in keyof VisibilityGameSettings]:string }
const draftOf=(game:VisibilityGame):GameDraft=>({
  mgid:game.mgid??'',roomId:game.roomId??'',machineUid:game.machineUid??'',
  humanCount:game.humanCount==null?'':String(game.humanCount),aiCount:game.aiCount==null?'':String(game.aiCount),
  aiLevel:game.aiLevel==null?'':String(game.aiLevel),peerUid:game.peerUid??'',runawayUid:game.runawayUid??'',
})

export function VisibilityGamePicker({options,selected,choose,locked,saved,onBusy,device}:{device:string|null;options:VisibilityOptions;selected:number[];choose:(ids:number[])=>void;locked:boolean;saved:()=>void;onBusy:(busy:boolean)=>void}) {
  const [search,setSearch]=useState(''),[editing,setEditing]=useState<VisibilityGame|null>(null)
  const [draft,setDraft]=useState<GameDraft|null>(null),[error,setError]=useState(''),[saving,setSaving]=useState(false),[calibrating,setCalibrating]=useState(false)
  const games = options.games ?? []
  const visible = games.filter(game => (game.name + ' ' + (game.shortName ?? '')).toLowerCase().includes(search.trim().toLowerCase()))
  const selectedSet = new Set(selected)
  const byId = new Map(games.map(game => [game.id, game]))
  const toggle = (id: number) => choose(selectedSet.has(id) ? selected.filter(item => item !== id) : [...selected, id])
  function open(game:VisibilityGame){setEditing(game);setDraft(draftOf(game));setError('')}
  function close(){if(!saving&&!calibrating){setEditing(null);setDraft(null);setError('')}}
  function field(key:keyof GameDraft,label:string,placeholder='',numeric=false){
    return <label className="grid gap-1 text-sm">{label}<Input aria-label={'显隐游戏'+label} disabled={locked||saving} inputMode={numeric?'numeric':undefined} value={draft?.[key]??''} placeholder={placeholder} onChange={e=>setDraft(before=>before?{...before,[key]:e.target.value}:before)}/></label>
  }
  async function save(){
    if(!editing||!draft||saving||calibrating||locked)return
    setError('')
    const number=(key:'humanCount'|'aiCount'|'aiLevel')=>draft[key].trim()===''?null:Number(draft[key])
    const counts={humanCount:number('humanCount'),aiCount:number('aiCount'),aiLevel:number('aiLevel')}
    if(Object.values(counts).some(value=>value!=null&&(!Number.isSafeInteger(value)||value<0))){setError('人数和等级须为非负整数，留空时沿用用例设置');return}
    const text=(key:'roomId'|'machineUid'|'peerUid'|'runawayUid')=>draft[key].trim()||null
    setSaving(true);onBusy(true)
    try{
      await visibilityApi.saveGame(editing.id,{mgid:draft.mgid.trim(),roomId:text('roomId'),machineUid:text('machineUid'),peerUid:text('peerUid'),runawayUid:text('runawayUid'),...counts})
      setEditing(null);setDraft(null);saved()
    }catch(failure){setError((failure as Error).message??String(failure))}
    finally{setSaving(false);onBusy(false)}
  }
  return <>
    <GameListCard games={visible} total={games.length} selected={selectedSet} toggle={toggle} configure={open}
      toolbar={<>
        <Button type="button" size="sm" variant="outline" disabled={locked || saving || visible.every(game => selectedSet.has(game.id))}
          onClick={() => choose([...selected, ...visible.filter(game => !selectedSet.has(game.id)).map(game => game.id)])}>{search.trim() ? '全选筛选结果' : '全选'}</Button>
        <Button type="button" size="sm" variant="outline" disabled={locked || saving || !selected.length} onClick={() => choose([])}>清空</Button>
      </>}
      configured={game=>!!(game.mgid||game.roomId||game.machineUid||game.humanCount!=null||game.aiCount!=null)}
      configurationTitle={game=>'显隐配置 · '+(game.shortName||game.name)} configurationTestId={game=>'visibility-game-config-'+game.id}
      disabled={locked||saving} testId="visibility-game-list"
      beforeList={<Input aria-label="筛选显隐游戏" placeholder="搜索游戏" value={search} onChange={e=>setSearch(e.target.value)}/>}
      afterList={selected.length > 0 && <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">查看测试顺序（{selected.length} 款游戏）</summary>
        <ol className="mt-2 max-h-32 list-decimal space-y-1 overflow-auto pl-5">
          {selected.map(id => <li key={id}>{byId.get(id)?.name ?? '已移除游戏'}</li>)}
        </ol>
      </details>}
      emptyMessage={games.length?'未找到匹配游戏':'游戏列表为空，列表来源为性能测试。'}/>
    <Dialog open={editing!=null} onOpenChange={open=>{if(!open)close()}}><DialogContent className="max-h-[88dvh] overflow-y-auto sm:max-w-xl"><DialogHeader><DialogTitle>显隐游戏配置 · {editing?.shortName||editing?.name}</DialogTitle></DialogHeader>
      <form className="space-y-4" onSubmit={e=>{e.preventDefault();void save()}}>
        <div className="grid gap-3 sm:grid-cols-2">
          {field('mgid','mgid','填写游戏标识',true)}{field('roomId','房间 ID','与手机当前房间一致')}
          {field('machineUid','本机玩家 UID','填写手机当前账号')}{field('peerUid','配合的真人队长 UID','非房主取消准备时填写')}
          {field('humanCount','真人数量','留空沿用请求配置',true)}{field('aiCount','人机数量','留空沿用请求配置',true)}
          {field('aiLevel','人机等级','留空沿用请求配置',true)}
          {field('runawayUid','逃跑AI UID','留空使用本轮第一名AI；填写后用于该AI入座及逃跑')}
        </div>
        {editing&&<VisibilityCalibration gameId={editing.id} device={device} locked={locked||saving} onBusy={value=>{setCalibrating(value);onBusy(value)}}/>}
        {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter><Button type="button" variant="outline" disabled={saving||calibrating} onClick={close}>取消</Button><Button type="submit" disabled={locked||saving||calibrating}>保存游戏配置</Button></DialogFooter>
      </form>
    </DialogContent></Dialog>
  </>
}
