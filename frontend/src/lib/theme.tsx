import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { appearanceApi, appearanceBackgroundUrl, applyAppearance, DEFAULT_APPEARANCE, validAppearance, type Appearance, type AppearanceBackgroundChange, type AppearanceSnapshot } from './appearance'

const CACHE_KEY = 'sudpanel-appearance-cache-v1'
function cached(): Appearance {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null')
    if (validAppearance(value)) return { ...DEFAULT_APPEARANCE, ...value }
    const old = localStorage.getItem('sudpanel-theme')
    if (old === 'light' || old === 'dark') return { ...DEFAULT_APPEARANCE, mode: old }
  } catch { /* 缓存不可读仍可启动 */ }
  return { ...DEFAULT_APPEARANCE }
}
interface ThemeCtx {
  theme: 'light' | 'dark'; toggle: () => void
  snapshot: AppearanceSnapshot; loading: boolean; loaded: boolean; saving: boolean; error: string | null
  reload: () => Promise<AppearanceSnapshot>; beginPreview: () => void
  preview: (value: Appearance, backgroundUrl?: string | null) => void; cancelPreview: () => void
  save: (value: Appearance, background?: AppearanceBackgroundChange) => Promise<void>
}
const ThemeContext = createContext<ThemeCtx | null>(null)
export function ThemeProvider({ children }: { children: ReactNode }) {
  const initial = useRef(cached())
  const saved = useRef<AppearanceSnapshot>({ revision: 0, configured: false, settings: initial.current, background: null })
  const effective = useRef(initial.current)
  const effectiveBackground = useRef<string | null>(null)
  const editing = useRef(false), pending = useRef(false), generation = useRef(0)
  const [snapshot, setSnapshot] = useState(saved.current)
  const [theme, setTheme] = useState<'light' | 'dark'>('dark')
  const [loading, setLoading] = useState(true), [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const render = useCallback((value: Appearance, backgroundUrl: string | null = effectiveBackground.current) => {
    effective.current = value
    effectiveBackground.current = backgroundUrl
    const dark = value.mode === 'dark' || (value.mode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
    applyAppearance(value, dark, backgroundUrl)
    setTheme(old => old === (dark ? 'dark' : 'light') ? old : dark ? 'dark' : 'light')
  }, [])
  const remember = (value: Appearance) => { try { localStorage.setItem(CACHE_KEY, JSON.stringify(value)) } catch { /* SQLite仍是正本 */ } }
  const reload = useCallback(async () => {
    const id = ++generation.current
    setLoading(true); setError(null)
    try {
      const next = await appearanceApi.read()
      if (id === generation.current) {
        if (!next.configured) next.settings = { ...next.settings, mode: initial.current.mode }
        saved.current = next; setSnapshot(next); setLoaded(true); remember(next.settings)
        if (!editing.current) render(next.settings, appearanceBackgroundUrl(next.background))
      }
      return next
    } catch (e) {
      if (id === generation.current) setError(e instanceof Error ? e.message : String(e))
      throw e
    } finally { if (id === generation.current) setLoading(false) }
  }, [render])
  useEffect(() => {
    render(initial.current)
    void reload().catch(() => {})
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const changed = () => { if (effective.current.mode === 'system') render(effective.current) }
    media.addEventListener('change', changed)
    return () => { ++generation.current; media.removeEventListener('change', changed) }
  }, [reload, render])
  const beginPreview = useCallback(() => { editing.current = true }, [])
  const preview = useCallback((value: Appearance, backgroundUrl?: string | null) => { editing.current = true; render(value, backgroundUrl) }, [render])
  const cancelPreview = useCallback(() => { editing.current = false; render(saved.current.settings, appearanceBackgroundUrl(saved.current.background)) }, [render])
  const save = useCallback(async (value: Appearance, background?: AppearanceBackgroundChange) => {
    if (pending.current) throw new Error('正在保存外观设置，请稍候')
    pending.current = true; setSaving(true); ++generation.current
    try {
      const next = await appearanceApi.save(saved.current.revision, value, background)
      saved.current = next; setSnapshot(next); remember(next.settings); setError(null)
      editing.current = false; render(next.settings, appearanceBackgroundUrl(next.background))
    } finally { pending.current = false; setSaving(false) }
  }, [render])
  const toggle = () => {
    if (!loaded || loading || editing.current || pending.current) return
    const next: Appearance = { ...saved.current.settings, mode: theme === 'dark' ? 'light' : 'dark' }
    void save(next).catch(e => { render(saved.current.settings, appearanceBackgroundUrl(saved.current.background)); toast.error('主题保存失败：' + (e instanceof Error ? e.message : String(e))) })
  }
  return <ThemeContext.Provider value={{ theme, toggle, snapshot, loading, loaded, saving, error, reload, beginPreview, preview, cancelPreview, save }}>{children}</ThemeContext.Provider>
}
export function useTheme() {
  const value = useContext(ThemeContext)
  if (!value) throw new Error('主题上下文未初始化')
  return value
}
