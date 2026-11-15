import { req } from '@/lib/api'
import type { ResultStatus, TestPoint } from '@/types'

export interface WalkAttempt {
  id: number
  pointId: number
  ordinal: number
  startedAt?: string | null
  endedAt?: string | null
  log: string
  hitCount: number
  warning?: string | null
}
export interface WalkResult {
  pointId: number
  result: ResultStatus
  note?: string
  log?: string
  point: TestPoint
  createdAt?: string
  attemptId?: number | null
}
export interface WalkRun {
  id: number
  runId: number
  status: 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'STOPPED'
  revision: number
  index: number
  done: number
  total: number
  current: TestPoint | null
  points: TestPoint[]
  pendingLog: string | null
  captureStartedAt?: string | null
  captureEndedAt?: string | null
  attempts: WalkAttempt[]
  results: WalkResult[]
  deviceSerial: string
  gameName?: string
  appVersion?: string
  environment?: string
  note?: string
  parentRunId?: number | null
  startTime?: string
  endTime?: string | null
  notice?: string | null
}
export interface WalkConfig {
  id: number
  name: string
  pointIds: number[]
  gameName: string
  appVersion: string
  environment: string
  note: string
  updatedAt?: string
}
export type WalkConfigInput = Omit<WalkConfig, 'id' | 'updatedAt'>
export interface WalkStart {
  deviceSerial: string
  pointIds: number[]
  gameName: string
  appVersion: string
  environment: string
  note: string
  parentRunId?: number
}
export type WalkActionName = 'capture' | 'judge' | 'skip' | 'pause' | 'resume' | 'stop'
export interface WalkActionInput {
  expectedPointId?: number
  expectedRevision: number
  result?: ResultStatus
  note?: string
}
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const base = '/api/walkthrough'
export const walkthroughApi = {
  configs: () => req<WalkConfig[]>(`${base}/configs`),
  createConfig: (input: WalkConfigInput) => req<WalkConfig>(`${base}/configs`, json('POST', input)),
  updateConfig: (id: number, input: WalkConfigInput) => req<WalkConfig>(`${base}/configs/${id}`, json('PUT', input)),
  deleteConfig: (id: number) => req<void>(`${base}/configs/${id}`, { method: 'DELETE' }),
  points: (all = false) => req<TestPoint[]>(`${base}/points${all ? '?all=true' : ''}`),
  createPoint: (point: TestPoint) => req<TestPoint>(`${base}/points`, json('POST', point)),
  updatePoint: (point: TestPoint) => req<TestPoint>(`${base}/points/${point.id}`, json('PUT', point)),
  deletePoint: (id: number) => req<void>(`${base}/points/${id}`, { method: 'DELETE' }),
  runs: (signal?: AbortSignal) => req<WalkRun[]>(`${base}/runs`, undefined, { signal }),
  run: (id: number, signal?: AbortSignal) => req<WalkRun>(`${base}/runs/${id}`, undefined, { signal }),
  start: (input: WalkStart) => req<WalkRun>(`${base}/runs`, json('POST', input)),
  action: (id: number, action: WalkActionName, input: WalkActionInput) => req<WalkRun>(`${base}/runs/${id}/${action}`, json('POST', input)),
  report: (id: number) => `${base}/runs/${id}/report`,
  export: (id: number) => `${base}/runs/${id}/export`,
}
export const walkDirection = (value: string) => value?.toUpperCase() === 'APPTOMG' ? 'APP→MG' : 'MG→APP'
export const walkStatus = (value: string) => ({ RUNNING: '走查中', PAUSED: '已暂停', COMPLETED: '已完成', STOPPED: '已停止' }[value] ?? value)
export const walkTime = (value?: string | null) => {
  if (!value) return '未记录'
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false }) : value
}
