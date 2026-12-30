import { req } from '@/lib/api'
import type { ApiCase, ApiVarSet } from '@/types'

export interface InterfaceGroup { id:number; name:string; envId?:number|null; caseCount?:number }
export interface EnvironmentGroup { id:number; name:string }
export interface PerformanceEnvironment {
  id:number; name:string; groupId:number|null; isDefault:boolean; strictVariables?:boolean|null
}
export interface EnvironmentDetail extends PerformanceEnvironment {
  variables:ApiVarSet
  sign:{ enabled:boolean; appId:string|null; nonce:string|null; mgId:string|null; hasSecret:boolean; appSecret?:string|null }
}
export interface InterfaceSelection {
  groupId:number|null; envId:number|null; caseBatch:number|null; caseStart:number|null; caseEnd:number|null; caseClear:number|null; caseRunaway?:number|null; caseLeave?:number|null; caseReady?:number|null; caseCancelReady?:number|null
}
export type GroupBinding = Pick<InterfaceSelection,'caseBatch'|'caseStart'|'caseEnd'|'caseClear'|'caseRunaway'|'caseLeave'|'caseReady'|'caseCancelReady'>
export interface InterfaceState {
  groups:InterfaceGroup[]; envGroups:EnvironmentGroup[]; environments:PerformanceEnvironment[]
  cases:ApiCase[]; selection:InterfaceSelection
}
export type CaseDraft = Omit<ApiCase,'id'> & { id?:number|null }
export const interfaceRoles = [
  ['caseBatch','批量加入玩家'], ['caseStart','开局'], ['caseEnd','结束游戏'], ['caseClear','清理房间'],
] as const
export type InterfaceRole = typeof interfaceRoles[number][0] | 'caseRunaway' | 'caseLeave' | 'caseReady' | 'caseCancelReady'
const json=(method:string,body:unknown)=>({method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
export function createInterfaceApi(base:string) {
  return {
  state:()=>req<InterfaceState>(base+'/state'),
  selection:(value:InterfaceSelection)=>req<unknown>(base+'/selection',json('PUT',value)),
  groupBinding:(id:number)=>req<GroupBinding>(base+'/groups/'+id+'/binding'),
  saveGroupBinding:(id:number,value:GroupBinding)=>req<GroupBinding>(base+'/groups/'+id+'/binding',json('PUT',value)),
  createGroup:(name:string)=>req<InterfaceGroup>(base+'/groups',json('POST',{name})),
  renameGroup:(group:InterfaceGroup,name:string)=>req<unknown>(base+'/groups/'+group.id,json('PUT',{name,envId:group.envId})),
  deleteGroup:(id:number)=>req<unknown>(base+'/groups/'+id,{method:'DELETE'}),
  createEnvGroup:(name:string)=>req<EnvironmentGroup>(base+'/env-groups',json('POST',{name})),
  renameEnvGroup:(id:number,name:string)=>req<unknown>(base+'/env-groups/'+id,json('PUT',{name})),
  deleteEnvGroup:(id:number)=>req<unknown>(base+'/env-groups/'+id,{method:'DELETE'}),
  environment:(id:number)=>req<EnvironmentDetail>(base+'/environments/'+id),
  createEnvironment:(name:string,groupId:number|null)=>req<PerformanceEnvironment>(base+'/environments',json('POST',{name,groupId})),
  saveEnvironment:(value:EnvironmentDetail)=>req<unknown>(base+'/environments/'+value.id,json('PUT',value)),
  deleteEnvironment:(id:number)=>req<unknown>(base+'/environments/'+id,{method:'DELETE'}),
  saveCase:(value:CaseDraft)=>req<ApiCase>(base+'/cases'+(value.id?'/'+value.id:''),json(value.id?'PUT':'POST',value)),
  deleteCase:(id:number)=>req<unknown>(base+'/cases/'+id,{method:'DELETE'}),
}
}

export type InterfaceApi = ReturnType<typeof createInterfaceApi>
export type InterfaceRoles = readonly (readonly [InterfaceRole,string])[]
export const perfInterfaces = createInterfaceApi('/api/perf/interfaces')
