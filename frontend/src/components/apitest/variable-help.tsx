import { SYSTEM_SUGGESTIONS } from '@/lib/apitest-workspace'
import type { ApiVarSet } from '@/types'
import type { VarSuggestion } from '@/lib/var-suggest'

export function VariableHelp({ vars, systemVariables = SYSTEM_SUGGESTIONS }: { vars?: ApiVarSet; systemVariables?: VarSuggestion[] }) {
  const conflicts = vars ? [...vars.base, ...vars.header, ...vars.body].filter(v => ['times', 'app_id', 'mg_id', 'nonce', 'sign'].includes(v.name.trim())).map(v => v.name.trim()) : []
  return <details className="rounded border bg-muted/20 p-2 text-xs">
    <summary className="cursor-pointer font-medium">动态变量与请求链变量</summary>
    <div className="mt-2 grid gap-1 sm:grid-cols-2">{systemVariables.map(v => <div key={v.name}><code className="text-fuchsia-700 dark:text-fuchsia-300">{'{{' + v.name + '}}'}</code><span className="ml-2 text-muted-foreground">{v.group}</span></div>)}</div>
    <p className="mt-2 text-muted-foreground">同名系统变量优先。动态值在发送时生成。</p>
    <p className="mt-2 text-muted-foreground">基址变量仅在地址中生效，同名时优先。正文和请求头分别使用各自变量组。</p>
    <p className="mt-2 text-muted-foreground">需要发送字面双花括号时写 <code>{'{{!name}}'}</code>，实际发送 <code>{'{{name}}'}</code>；此写法也保护系统、请求链和旧签名变量。请求级严格设置优先于环境，旧环境未设置时保持警告兼容。</p>
    {conflicts.length > 0 && <p role="alert" className="mt-2 text-amber-700 dark:text-amber-400">同名旧变量：{[...new Set(conflicts)].join('、')}。系统时间戳： {'{{$timestamp}}'}。</p>}
  </details>
}
