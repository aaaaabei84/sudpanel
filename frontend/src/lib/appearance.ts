import { req } from './api'

export interface Appearance {
  schemaVersion: 1
  mode: 'light' | 'dark' | 'system'
  backgroundA: string
  backgroundB: string
  accent: string
  controlOpacity: number
  surfaceOpacity: number
  blur: number
  radius: number
  shadow: number
  reducedEffects: boolean
}
export interface AppearanceBackground { sha256: string; contentType: 'image/png' | 'image/jpeg' }
export type AppearanceBackgroundChange = { action: 'REMOVE' } | { action: 'REPLACE'; dataUrl: string }
export interface AppearanceSnapshot { revision: number; configured: boolean; settings: Appearance; background: AppearanceBackground | null; warning?: string | null }
export function appearanceBackgroundUrl(background: AppearanceBackground | null): string | null {
  return background ? `/api/appearance/background?sha256=${background.sha256}` : null
}
export const DEFAULT_APPEARANCE: Appearance = {
  schemaVersion: 1, mode: 'system', backgroundA: '#93c5fd', backgroundB: '#f9a8d4',
  accent: '#2563eb', controlOpacity: 0, surfaceOpacity: 45, blur: 20, radius: 24, shadow: 45, reducedEffects: false,
}
export const APPEARANCE_PRESETS = [
  { name: '默认毛玻璃', values: DEFAULT_APPEARANCE },
  { name: '更通透', values: { ...DEFAULT_APPEARANCE, surfaceOpacity: 40, blur: 14, shadow: 35 } },
  { name: '高对比', values: { ...DEFAULT_APPEARANCE, surfaceOpacity: 95, blur: 8, shadow: 25 } },
  { name: '减少特效', values: { ...DEFAULT_APPEARANCE, surfaceOpacity: 95, blur: 0, shadow: 10, reducedEffects: true } },
] as const

export function validAppearance(value: unknown): value is Appearance {
  if (!value || typeof value !== 'object') return false
  const p = value as Record<string, unknown>
  const number = (key: string, min: number, max: number) => typeof p[key] === 'number' && Number.isInteger(p[key]) && Number(p[key]) >= min && Number(p[key]) <= max
  return p.schemaVersion === 1 && typeof p.mode === 'string' && ['light', 'dark', 'system'].includes(p.mode)
    && ['backgroundA', 'backgroundB', 'accent'].every(key => typeof p[key] === 'string' && /^#[0-9a-f]{6}$/i.test(String(p[key])))
    && (p.controlOpacity === undefined || number('controlOpacity', 0, 100)) && number('surfaceOpacity', 0, 100) && number('blur', 0, 24) && number('radius', 12, 28) && number('shadow', 0, 100)
    && typeof p.reducedEffects === 'boolean'
}
export function sameAppearance(a: Appearance, b: Appearance) {
  return Object.keys(DEFAULT_APPEARANCE).every(k => a[k as keyof Appearance] === b[k as keyof Appearance])
}
export function checkedSnapshot(value: AppearanceSnapshot): AppearanceSnapshot {
  if (!Number.isSafeInteger(value?.revision) || value.revision < 0 || typeof value.configured !== 'boolean' || !validAppearance(value.settings)) throw new Error('外观设置响应无效，请重新加载')
  const background = value.background ?? null
  if (background !== null && (typeof background !== 'object' || !/^[0-9a-f]{64}$/.test(background.sha256) || !['image/png', 'image/jpeg'].includes(background.contentType))) throw new Error('背景图片响应无效，请重新加载')
  return { ...value, settings: { ...DEFAULT_APPEARANCE, ...value.settings }, background }
}
export const appearanceApi = {
  read: (signal?: AbortSignal) => req<AppearanceSnapshot>('/api/appearance', { signal }).then(checkedSnapshot),
  save: (expectedRevision: number, settings: Appearance, background?: AppearanceBackgroundChange) => req<AppearanceSnapshot>('/api/appearance', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRevision, settings, ...(background ? { background } : {}) }),
  }).then(checkedSnapshot),
}
function rgb(hex: string) { return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)) }
function luminance(color: number[]) {
  return color.map(n => { const x = n / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4 }).reduce((s, x, i) => s + x * [0.2126, 0.7152, 0.0722][i], 0)
}
export function contrast(a: string, b: string) {
  const [x, y] = [luminance(rgb(a)), luminance(rgb(b))].sort((v, w) => w - v)
  return (x + 0.05) / (y + 0.05)
}
// 强调色也用于文字，按数据底板保证对比度。
export function readableAccent(accent: string, dark: boolean) {
  const base = rgb(accent), background = dark ? '#172235' : '#ffffff'
  for (let i = 0; i <= 100; i++) {
    const mixed = '#' + base.map(n => Math.round(n + ((dark ? 255 : 0) - n) * i / 100).toString(16).padStart(2, '0')).join('')
    if (contrast(mixed, background) >= 4.5) return mixed
  }
  return dark ? '#ffffff' : '#000000'
}
export function applyAppearance(settings: Appearance, dark: boolean, backgroundUrl: string | null = null) {
  const root = document.documentElement
  root.classList.toggle('dark', dark)
  root.dataset.appearance = 'glass'
  root.dataset.reducedEffects = String(settings.reducedEffects)
  root.dataset.customBackground = String(Boolean(backgroundUrl))
  root.style.colorScheme = dark ? 'dark' : 'light'
  const accent = readableAccent(settings.accent, dark)
  const foreground = contrast(accent, '#ffffff') >= contrast(accent, '#101827') ? '#ffffff' : '#101827'
  // 玻璃按钮透出底板，文字对比度要依据混合后的颜色，而非实心强调色。
  const alpha = settings.reducedEffects ? .97 : settings.surfaceOpacity / 100
  const card = rgb(dark ? '#172235' : '#ffffff')
  const glassAccent = '#' + rgb(accent).map((n, i) => Math.round(n * alpha + card[i] * (1 - alpha)).toString(16).padStart(2, '0')).join('')
  const glassForeground = contrast(glassAccent, '#ffffff') >= contrast(glassAccent, '#101827') ? '#ffffff' : '#101827'
  const vars: Record<string, string> = {
    '--page-color-a': settings.backgroundA, '--page-color-b': settings.backgroundB,
    '--page-background-image': backgroundUrl ? `url(${JSON.stringify(backgroundUrl)})` : 'none',
    '--primary': accent, '--primary-foreground': foreground, '--glass-primary-foreground': glassForeground, '--ring': accent,
    '--sidebar-primary': accent, '--sidebar-primary-foreground': foreground, '--sidebar-ring': accent,
    '--control-opacity': settings.reducedEffects ? '0.97' : String((settings.controlOpacity ?? 0) / 100),
    '--surface-opacity': settings.reducedEffects ? '0.97' : String(settings.surfaceOpacity / 100),
    '--glass-blur': (settings.reducedEffects ? 0 : settings.blur) + 'px',
    '--glass-radius': settings.radius + 'px', '--radius': Math.round(settings.radius * 0.55) + 'px',
    '--surface-shadow-alpha': String(settings.reducedEffects ? 0.05 : settings.shadow / 500),
  }
  for (const [key, value] of Object.entries(vars)) root.style.setProperty(key, value)
}
