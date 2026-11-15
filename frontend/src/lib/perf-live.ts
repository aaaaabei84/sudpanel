import type { PerfLiveWindow } from '@/types'

export const LIVE_MEMORY = [
  { key: 'java', field: 'javaHeapKb', name: 'Java 堆', color: '#0ea5e9' },
  { key: 'native', field: 'nativeHeapKb', name: 'Native 堆', color: '#dc2626' },
  { key: 'graphics', field: 'graphicsKb', name: '图形', color: '#8b5cf6' },
  { key: 'code', field: 'codeKb', name: '代码与资源', color: '#f59e0b' },
  { key: 'other', field: 'privateOtherKb', name: '私有其它', color: '#10b981' },
  { key: 'system', field: 'systemKb', name: '系统', color: '#64748b' },
] as const

function metric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}
export function liveMb(value: unknown): number | null {
  const n = metric(value)
  return n == null ? null : Math.round(n / 1024 * 100) / 100
}

/** 采样点自身的本地时钟时间；不以页面当前时间或横轴偏移推算缺失值。 */
export function liveTime(value: unknown): string {
  const millis = metric(value)
  if (millis == null) return '未记录'
  const date = new Date(millis)
  if (!Number.isFinite(date.getTime())) return '未记录'
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

export function livePoints(window?: PerfLiveWindow | null) {
  const samples = window?.samples ?? []
  const timed = samples.length > 0 && samples.every(({ sample }, i) => {
    const offset = metric(sample.quality?.offsetMs)
    const previous = i > 0 ? metric(samples[i - 1].sample.quality?.offsetMs) : 0
    return offset != null && previous != null && offset >= previous
  })
  return {
    timed,
    points: samples.map(({ index, sample }) => {
      const cpu = metric(sample.cpuPercent)
      const cores = metric(sample.cpuCores)
      return {
        index,
        tsMillis: metric(sample.tsMillis),
        x: timed ? Number((sample.quality!.offsetMs! / 1000).toFixed(3)) : index,
        cpuSingle: cpu,
        cpuSystem: cpu != null && cores != null && cores > 0 ? Math.round(cpu / cores * 100) / 100 : null,
        pss: liveMb(sample.pssKb), rss: liveMb(sample.rssKb),
        java: liveMb(sample.javaHeapKb), native: liveMb(sample.nativeHeapKb),
        graphics: liveMb(sample.graphicsKb), code: liveMb(sample.codeKb),
        other: liveMb(sample.privateOtherKb), system: liveMb(sample.systemKb),
      }
    }),
  }
}
