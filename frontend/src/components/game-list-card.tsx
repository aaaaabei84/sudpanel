import { useId, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronUp, Tag } from 'lucide-react'
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

type GameItem={id:number;name:string;shortName?:string|null}
interface Props<T extends GameItem>{
  games:T[]; selected:ReadonlySet<number>; toggle:(id:number)=>void
  configure:(game:T)=>void; configured:(game:T)=>boolean; configurationTitle?:(game:T)=>string
  toolbar?:ReactNode; beforeList?:ReactNode; afterList?:ReactNode
  rowActions?:(game:T,index:number)=>ReactNode
  loading?:boolean; disabled?:boolean; total?:number; testId?:string
  emptyMessage?:string; configurationTestId?:(game:T)=>string
}
export function GameListCard<T extends GameItem>({games,selected,toggle,configure,configured,configurationTitle,toolbar,beforeList,afterList,rowActions,loading=false,disabled=false,total=games.length,testId,emptyMessage='暂无游戏，先连接设备点「扫描游戏」',configurationTestId}:Props<T>){
  const [expanded,setExpanded]=useState(true)
  const contentId=useId()
  return <Card data-testid={testId} data-liquid-effects="off">
    <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
      <CardTitle className="text-base">游戏列表</CardTitle>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">已选 {selected.size} / {total}</span>
        {toolbar}
        <Button type="button" size="sm" variant="outline" aria-expanded={expanded} aria-controls={contentId} onClick={()=>setExpanded(value=>!value)}>
          {expanded?<ChevronUp className="mr-1 h-3.5 w-3.5"/>:<ChevronDown className="mr-1 h-3.5 w-3.5"/>}{expanded?'收起':'展开'}
        </Button>
      </div>
    </CardHeader>
    <CardContent id={contentId} hidden={!expanded} className="space-y-2">
      {beforeList}
      {loading?<div className="grid max-h-72 grid-cols-1 gap-2 overflow-auto sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({length:6},(_,index)=><Skeleton key={index} className="h-8 rounded-md"/>)}
      </div>:games.length===0?<div className="py-6 text-center text-sm text-muted-foreground">{emptyMessage}</div>:
        <div className="grid max-h-72 grid-cols-1 gap-1 overflow-auto sm:grid-cols-2 lg:grid-cols-3">
          {games.map((game,index)=><div key={game.id} data-liquid-option="game-row" data-selected={selected.has(game.id)}
            className="group flex cursor-pointer items-center gap-1 rounded-md px-2 py-1.5 hover:bg-muted/50"
            onClick={event=>{
              if(disabled||event.target instanceof Element&&event.target.closest('button,input,select,textarea,a,[role="button"],[role="checkbox"]'))return
              toggle(game.id)
            }}>
            <Checkbox className="shrink-0" checked={selected.has(game.id)} disabled={disabled} aria-label={'选择 '+game.name} onCheckedChange={()=>toggle(game.id)}/>
            <span className="relative z-1 min-w-0 flex-1 cursor-pointer truncate text-sm" title={game.name}>{game.shortName||game.name}</span>
            <span className="relative z-1 font-mono text-xs text-muted-foreground">#{game.id}</span>
            <Button type="button" size="icon" variant="ghost" disabled={disabled}
              className={cn('h-6 w-6 shrink-0',configured(game)?'text-primary opacity-100':'opacity-0 group-hover:opacity-100 focus-visible:opacity-100')}
              onClick={()=>configure(game)} title={configurationTitle?.(game)||'设置游戏参数'} aria-label={'设置 '+game.name} data-testid={configurationTestId?.(game)}>
              <Tag className="h-3.5 w-3.5"/>
            </Button>
            {rowActions?.(game,index)}
          </div>)}
        </div>}
      {afterList}
    </CardContent>
  </Card>
}
