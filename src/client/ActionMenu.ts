import { createElement as h, useEffect, useState } from 'react'
import type { RefObject } from 'react'
import { Button, IconChevronDownOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'

interface ActionMenuProps {
  label: string
  primary?: boolean
  disabled: boolean
  buttonRef: RefObject<HTMLButtonElement | null>
  items: readonly MenuEntry[]
  onSelect: (id: string) => void
}

/** 官方菜单负责定位、键盘选择、关闭与焦点返回；选项只打开相应操作弹窗。 */
export function ActionMenu({ label, primary, disabled, buttonRef, items, onSelect }: ActionMenuProps) {
  const [open, setOpen] = useState(false)
  useEffect(() => { if (disabled) setOpen(false) }, [disabled])
  return h(Menu, { open: open && !disabled, anchorRef: buttonRef, portal: true, autoFocus: true,
    align: 'start', items, returnFocus: () => buttonRef.current, onClose: () => setOpen(false),
    onSelect: id => {
      if (disabled) return
      setOpen(false)
      buttonRef.current?.focus()
      onSelect(id)
    },
    anchor: h(Button, { ref: buttonRef, size: 'sm', variant: primary ? 'primary' : 'outline', disabled,
      'aria-haspopup': 'menu', 'aria-expanded': open && !disabled, onClick: () => setOpen(value => !value),
    }, label, h(IconChevronDownOutlineRegular, { size: 14 })),
  })
}
