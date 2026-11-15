// 2026-09-28（v1.2 #6）修复：原先从 next-themes 取 useTheme，但本项目只挂载了自研 ThemeProvider，
// next-themes 的 Provider 从未挂载 → 永远取默认 system，Toast 不跟随界面明暗；且两者同名易误引。
// 现改用自研 lib/theme.tsx 的 useTheme（其返回 { theme: 'light'|'dark', toggle }）。
import { Toaster as Sonner, type ToasterProps } from "sonner"
import { CircleCheckIcon, InfoIcon, TriangleAlertIcon, OctagonXIcon, Loader2Icon } from "lucide-react"
import { useTheme } from "@/lib/theme"

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme } = useTheme()

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group [&_[data-sonner-toast][data-front=true][data-mounted=false][data-removed=false]]:[--y:translateY(0)]!"
      icons={{
        success: (
          <CircleCheckIcon className="size-4" />
        ),
        info: (
          <InfoIcon className="size-4" />
        ),
        warning: (
          <TriangleAlertIcon className="size-4" />
        ),
        error: (
          <OctagonXIcon className="size-4" />
        ),
        loading: (
          <Loader2Icon className="size-4 animate-spin" />
        ),
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
          top: "50%",
          bottom: "auto",
          left: "50%",
          width: "min(var(--width), calc(100vw - 2rem))",
          transform: "translate(-50%, calc(var(--front-toast-height, 0px) / -2))",
          transition: "none",
        } as React.CSSProperties
      }
      toastOptions={{
        style: { width: "100%", transitionDuration: "var(--popup-enter-duration)", transitionTimingFunction: "var(--popup-enter-easing)" },
        classNames: {
          toast: "cn-toast",
        },
      }}
      {...props}
    />
  )
}

export { Toaster }
