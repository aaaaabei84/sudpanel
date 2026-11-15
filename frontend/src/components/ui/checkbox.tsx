import * as React from "react"
import { cn } from "cn"
import { Checkbox as CheckboxPrimitive } from "radix-ui"
import { CheckIcon, MinusIcon } from "lucide-react"

function Checkbox({
  className,
  checked,
  ...props
}: React.ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      checked={checked}
      className={cn(
        "peer relative flex size-[18px] shrink-0 items-center justify-center rounded-[5px] border border-input outline-none",
        className
      )}
      {...props}
    >
      <span data-slot="checkbox-face" className="pointer-events-none inline-grid place-content-center" aria-hidden="true">
        <CheckboxPrimitive.Indicator data-slot="checkbox-indicator">
          <CheckIcon data-check-mark="checked" />
          <MinusIcon data-check-mark="indeterminate" />
        </CheckboxPrimitive.Indicator>
      </span>
    </CheckboxPrimitive.Root>
  )
}

export { Checkbox }

