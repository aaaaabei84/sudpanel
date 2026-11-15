import { createInterfaceApi, type InterfaceRoles } from '@/lib/perf-interfaces'

export const visibilityInterfaces = createInterfaceApi('/api/visibility/interfaces')
export const visibilityInterfaceRoles:InterfaceRoles = [['caseBatch','批量加入玩家'],['caseStart','开始游戏'],['caseClear','清理房间'],['caseRunaway','玩家逃跑']]
