import { createInterfaceApi, type InterfaceRole, type InterfaceRoles } from '@/lib/perf-interfaces'

export const visibilityInterfaces = createInterfaceApi('/api/visibility/interfaces')
export const visibilityInterfaceRoles: InterfaceRoles = [
  ['caseBatch', '批量加入玩家'], ['caseLeave', '退出座位'], ['caseReady', '准备'], ['caseCancelReady', '取消准备'],
  ['caseStart', '开始游戏'], ['caseClear', '清理房间'], ['caseRunaway', '玩家逃跑'],
]

export function requiredVisibilityRoles(scenes: ReadonlySet<string>): Set<InterfaceRole> {
  const required = new Set<InterfaceRole>()
  const has = (...values: string[]) => values.some(scene => scenes.has(scene))
  if (has('JOINED', 'READY', 'NON_HOST', 'SETTLED', 'CAPTAIN', 'KICK', 'PLAYING', 'PLAYING_SETTINGS', 'RUNAWAY')) {
    required.add('caseBatch')
    required.add('caseClear')
  }
  if (has('JOINED', 'READY', 'NON_HOST')) required.add('caseLeave')
  if (has('READY', 'NON_HOST')) {
    required.add('caseReady')
    required.add('caseCancelReady')
  }
  if (has('SETTLED', 'PLAYING', 'PLAYING_SETTINGS', 'RUNAWAY')) required.add('caseStart')
  if (has('RUNAWAY')) required.add('caseRunaway')
  return required
}
