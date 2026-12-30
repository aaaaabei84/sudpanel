import { req } from '@/lib/api'

export type VisibilityVerdict = 'PENDING' | 'PASS' | 'FAIL' | 'UNKNOWN'
export interface VisibilityCase {
  id: string
  name: string
  fields: string[]
  scene: string
}
export interface VisibilityGameSettings {
  mgid:string;roomId:string|null;machineUid:string|null;humanCount:number|null;aiCount:number|null;aiLevel:number|null;peerUid:string|null;runawayUid:string|null
}
export interface VisibilityGame extends VisibilityGameSettings {id:number;name:string;shortName:string}
export interface SceneRequest {method:string;url:string;headers:string;body:string;expectCode:string}
export interface SceneSetup {batchRequest?:SceneRequest;cleanupRequest?:SceneRequest;envId:number|null;roomId:string;peerUid:string;prepare:number[];settle:number[];cleanup:number|null;verifyCleanup:number|null;confirmed:boolean}
export interface VisibilityOptions {
  games?:VisibilityGame[]; envs?:{id:number;name:string}[]; apiCases?:{id:number;name:string;groupId:number|null;groupName:string|null}[]
  profileReady: boolean
  gameName: string
  entryText: string
  cases: VisibilityCase[]
  notice: string
}
export interface VisibilityEvidence {
  screenshot: string
  configFile: string
  logFile: string
  capturedAt: string
  configStatus: 'MATCH' | 'MISMATCH'
  issues: string[]
  expected: Record<string, boolean>
  actual: Record<string, boolean>
  debugHidden: boolean
  sceneVerified: boolean
  sceneLogFile?: string
  sceneNote?: string
  extraScreenshots?: string[]
}
export interface VisibilityCaseResult extends VisibilityCase {
  gameId?: number
  gameName?: string
  caseId?: string
  status: 'PENDING' | 'COLLECTING' | 'PARTIAL' | 'CAPTURED' | 'FAILED' | 'STOPPED'
  error: string
  baseline: VisibilityEvidence | null
  hidden: VisibilityEvidence | null
  verdict: VisibilityVerdict
  note: string
}
export interface VisibilityRun {
  resumeEligible?: boolean
  resumeDeviceSerial?: string
  attempt?: number
  attemptStartedAt?: string
  previousAttempts?: {attempt:number;status:VisibilityRun['status'];startedAt:string;endedAt:string|null;notice?:string;failedResults?:{id:string;status:string;error?:string}[]}[]
  games?: {id:number; name:string}[]
  sceneCleanup?:string
  sceneApiSteps?:{time:string;gameId?:number;gameName?:string;phase:string;name:string;httpStatus:number|null;code:string|null;verdict:string;elapsedMs?:number|null;timeoutMs?:number;reason?:string|null;error?:string|null;attempt?:number;retryPlanned?:boolean}[]
  id: string
  revision: number
  status: 'RUNNING' | 'STOPPING' | 'COMPLETED' | 'FAILED' | 'STOPPED' | 'INTERRUPTED' | 'RESTORE_FAILED'
  gameName: string
  startedAt: string
  endedAt: string | null
  stopAt?: string
  stage: string
  notice: string
  restoration: 'PENDING' | 'RESTORED' | 'FAILED' | 'NOT_NEEDED'
  selectedCases: string[]
  results: VisibilityCaseResult[]
}
export type CalibrationRole='settings'|'gameSettings'
export interface CalibrationView {gameId:number;gameName:string;width:number;height:number;rotation:number|null;points:Partial<Record<CalibrationRole,{x:number;y:number}>>}
export interface CalibrationCapture {id:string;role:CalibrationRole;width:number;height:number;rotation:number;image:string;point:{x:number;y:number}|null}
const base = '/api/visibility'
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const runPath = (id: string) => `${base}/runs/${encodeURIComponent(id)}`

export const visibilityApi = {
  calibration:(game:number)=>req<CalibrationView>(base+'/games/'+game+'/calibration'),
  captureCalibration:(gameId:number,deviceSerial:string,role:CalibrationRole)=>req<CalibrationCapture>(base+'/calibration/capture',json('POST',{gameId,deviceSerial,role})),
  tryCalibration:(captureId:string,point:{x:number;y:number})=>req<{sent:boolean}>(base+'/calibration/try',json('POST',{captureId,...point})),
  saveCalibration:(captureId:string,point:{x:number;y:number})=>req<CalibrationView>(base+'/calibration',json('PUT',{captureId,...point})),
  options: (signal?: AbortSignal) => req<VisibilityOptions>(`${base}/options`, undefined, { signal }),
  runs: (signal?: AbortSignal) => req<VisibilityRun[]>(`${base}/runs`, undefined, { signal }),
  run: (id: string, signal?: AbortSignal) => req<VisibilityRun>(runPath(id), undefined, { signal }),
  remove: (id: string, expectedRevision: number) => req<{deleted:boolean;cleanupPending:boolean}>(runPath(id), json('DELETE', { expectedRevision, confirmed: true })),
  saveGame:(id:number,value:VisibilityGameSettings)=>req<{ok:boolean}>(base+'/games/'+id,json('PUT',value)),
  roomChecked:(id:string,revision:number)=>req<VisibilityRun>(base+'/runs/'+id+'/room-checked',json('POST',{revision,confirmed:true})),
  start: (deviceSerial:string,caseIds:string[],gameIds:number[],setup?:SceneSetup|null) => req<VisibilityRun>(base+'/runs', json('POST', {deviceSerial,caseIds,gameIds,setup})),
  resume: (id: string, expectedRevision: number, deviceSerial: string) =>
    req<VisibilityRun>(runPath(id) + '/resume', json('POST', {expectedRevision, confirmed: true, deviceSerial})),
  stop: (id: string) => req<VisibilityRun>(`${runPath(id)}/stop`, json('POST', {})),
  restore: (id: string) => req<VisibilityRun>(`${runPath(id)}/restore`, json('POST', {})),
  review: (id: string, caseId: string, verdict: VisibilityVerdict, note: string, expectedRevision: number) =>
    req<VisibilityRun>(`${runPath(id)}/review`, json('PUT', { caseId, verdict, note, expectedRevision })),
  file: (id: string, file: string) => `${runPath(id)}/files/${encodeURIComponent(file)}`,
}

export const visibilityRunning = (run?: VisibilityRun | null) => run?.status === 'RUNNING' || run?.status === 'STOPPING'
export const visibilityNeedsRestore = (run?: VisibilityRun | null) => !!run && !visibilityRunning(run) && (run.restoration === 'PENDING' || run.restoration === 'FAILED')
export const visibilityStatus = (status: VisibilityRun['status']) => ({ RUNNING: '采集中', STOPPING: '停止并恢复中', COMPLETED: '采集完成', FAILED: '采集失败', STOPPED: '已停止', INTERRUPTED: '运行中断', RESTORE_FAILED: '恢复失败' }[status])
export const visibilityVerdict = (verdict: VisibilityVerdict) => ({ PENDING: '待人工判定', PASS: '人工通过', FAIL: '人工失败', UNKNOWN: '无法判断' }[verdict])
export const visibilityTime = (value?: string | null) => {
  if (!value) return '未记录'
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false }) : value
}
