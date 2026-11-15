import { req } from '@/lib/api'
import type { PerfLiveWindow } from '@/types'

export type MonitorStatus = 'IDLE' | 'STARTING' | 'RUNNING' | 'WAIT_DEVICE' | 'WAIT_APP' | 'STOPPING' | 'STOPPED' | 'ERROR'
export interface MonitorState {
  sessionId: string | null
  status: MonitorStatus
  device: string | null
  packageName: string | null
  pid: number | null
  sampleIntervalMs: number
  startedAt?: string | null
  updatedAt?: string | null
  message: string
  liveSampling: PerfLiveWindow | null
  recordStartedAt?: string | null
  recordDurationMs?: number
  recordSampleCount?: number
  recordCapacity?: number
  autoRecordId?: string | null
  persistedSampleCount?: number
  lastSavedAt?: string | null
  threadEvidenceCount?: number
  recovered?: boolean
}
export interface MonitorOptions { defaultPackage: string; packages: string[] }
export interface MonitorRecord {
  id: string; gameName: string; note: string; device: string; packageName: string
  sampleIntervalMs: number; startedAt: string; endedAt: string; durationMs: number; sampleCount: number; savedAt: string
  autoSaved?: boolean; captureState?: string; stopReason?: string
}
export interface MonitorRecordPage { records: MonitorRecord[]; total: number; offset: number; limit: number }
export interface MonitorRecordDetail { record: MonitorRecord; liveSampling: PerfLiveWindow; offset: number }
const statuses = new Set<MonitorStatus>(['IDLE', 'STARTING', 'RUNNING', 'WAIT_DEVICE', 'WAIT_APP', 'STOPPING', 'STOPPED', 'ERROR'])
export const isMonitorActive = (status?: MonitorStatus) => status != null && ['STARTING', 'RUNNING', 'WAIT_DEVICE', 'WAIT_APP', 'STOPPING'].includes(status)
const stateResponse = (value: MonitorState): MonitorState => {
  if (!value || !statuses.has(value.status) || (value.sessionId != null && typeof value.sessionId !== 'string')) throw new Error('实时监测状态内容无效，请重试读取')
  return value
}
const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
export const monitorApi = {
  state: async (signal?: AbortSignal) => stateResponse(await req<MonitorState>('/api/monitor', undefined, { signal })),
  start: async (input: { device: string; packageName: string; sampleIntervalMs: number }) => stateResponse(await req<MonitorState>('/api/monitor/start', json(input))),
  resume: async (sessionId: string) => stateResponse(await req<MonitorState>(`/api/monitor/${encodeURIComponent(sessionId)}/resume`, json({}))),
  stop: async (sessionId: string) => stateResponse(await req<MonitorState>(`/api/monitor/${encodeURIComponent(sessionId)}/stop`, json({}))),
  clear: async (sessionId: string) => stateResponse(await req<MonitorState>(`/api/monitor/${encodeURIComponent(sessionId)}/clear`, json({}))),
  save: (sessionId: string, input: { gameName: string; note: string; saveKey: string }) => req<MonitorRecord>(`/api/monitor/${encodeURIComponent(sessionId)}/save`, json(input)),
  records: (offset = 0, signal?: AbortSignal) => req<MonitorRecordPage>(`/api/monitor/records?offset=${offset}`, undefined, { signal }),
  record: (id: string, offset = 0, signal?: AbortSignal) => req<MonitorRecordDetail>(`/api/monitor/records/${encodeURIComponent(id)}?offset=${offset}`, undefined, { signal }),
  deleteRecord: (id: string) => req<{ ok: boolean }>(`/api/monitor/records/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  options: (device: string, signal?: AbortSignal) => req<MonitorOptions>(`/api/monitor/options?device=${encodeURIComponent(device)}`, undefined, { signal }),
}

export const monitorExportUrl = (id: string, saved: boolean, format: 'csv' | 'zip' | 'html' = 'csv') => `/api/monitor/${saved ? 'records/' : ''}${encodeURIComponent(id)}/export?format=${format}`
