import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import type { Component, TuiMouseEvent, TuiMouseEventResult } from '@earendil-works/pi-tui'
import type { Theme } from '@earendil-works/pi-coding-agent'

const PAD_X = 1
const BUTTON_GAP = 2

export interface WidgetButton<Action extends string> {
  action: Action
  label: string
  primary?: boolean
}

export interface ButtonWidgetOptions<Action extends string> {
  theme: Theme
  /** Shown on a single row below the body, in order. */
  buttons: readonly WidgetButton<Action>[]
  /**
   * Renders the body lines, already wrapped to `contentWidth`. Lines are
   * prefixed with the widget's padding and truncated to the safe width.
   */
  renderBody: (contentWidth: number, theme: Theme) => string[]
  onAction: (action: Action) => void
}

/**
 * A widget that renders body lines followed by a row of mouse buttons and
 * handles the press/drag/release/click state machine for them. The button
 * row is laid out from `buttons`; press styling is applied while the pointer
 * is held on the button.
 *
 * Note: `handleMouse` mirrors what hosts expect from plugin widgets, including
 * swallowing the synthetic click that terminals emit right after a release.
 */
export function createButtonWidget<Action extends string>(options: ButtonWidgetOptions<Action>): Component {
  const { theme, buttons, renderBody, onAction } = options

  let cachedWidth: number | undefined
  let cachedLines: string[] | undefined
  let actionRow = 0
  let boxes: { action: Action; startCol: number; endCol: number }[] = []
  let pressed: Action | undefined
  let pressedInside = false
  let handledRelease = false

  const invalidate = () => {
    cachedWidth = undefined
    cachedLines = undefined
  }

  const hitTest = (x: number, y: number): Action | undefined => {
    if (y !== actionRow) {
      return undefined
    }
    for (const box of boxes) {
      if (x >= box.startCol && x < box.endCol) {
        return box.action
      }
    }
    return undefined
  }

  const component: Component = {
    render(width: number): string[] {
      const safeWidth = Math.max(1, width)
      if (cachedLines && cachedWidth === safeWidth) {
        return cachedLines
      }

      const pad = safeWidth > PAD_X * 2 ? ' '.repeat(PAD_X) : ''
      const padWidth = pad.length
      const contentWidth = Math.max(1, safeWidth - padWidth * 2)
      const lines = renderBody(contentWidth, theme).map(line => truncateToWidth(`${pad}${line}`, safeWidth))

      actionRow = lines.length
      boxes = []
      let rowText = pad
      let col = padWidth
      for (const [index, spec] of buttons.entries()) {
        if (index > 0) {
          rowText += ' '.repeat(BUTTON_GAP)
          col += BUTTON_GAP
        }
        const startCol = col
        const endCol = Math.min(safeWidth, startCol + visibleWidth(spec.label))
        if (startCol < safeWidth && endCol > startCol) {
          boxes.push({ action: spec.action, startCol, endCol })
        }
        const styled = spec.primary
          ? theme.fg('accent', theme.bold(spec.label))
          : theme.fg('muted', spec.label)
        rowText += pressed === spec.action && pressedInside ? theme.inverse(styled) : styled
        col += visibleWidth(spec.label)
      }

      lines.push(truncateToWidth(rowText, safeWidth, ''))
      cachedWidth = safeWidth
      cachedLines = lines
      return lines
    },

    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      if (!cachedLines || cachedWidth !== Math.max(1, event.width)) {
        component.render(event.width)
      }

      if (event.type === 'press') {
        if (event.button !== 'left') {
          return undefined
        }
        const hit = hitTest(event.x, event.y)
        if (!hit) {
          return undefined
        }
        pressed = hit
        pressedInside = true
        handledRelease = false
        invalidate()
        return { handled: true, capture: true, render: true }
      }

      if (event.type === 'drag') {
        if (!pressed) {
          return undefined
        }
        const inside = hitTest(event.x, event.y) === pressed
        if (inside !== pressedInside) {
          pressedInside = inside
          invalidate()
          return { handled: true, render: true }
        }
        return { handled: true, render: false }
      }

      if (event.type === 'release') {
        if (!pressed) {
          return undefined
        }
        const action = pressed
        const shouldTrigger = hitTest(event.x, event.y) === action
        pressed = undefined
        pressedInside = false
        // Alt-screen emits a synthetic click synchronously after release on the same cell.
        handledRelease = true
        queueMicrotask(() => {
          handledRelease = false
        })
        invalidate()
        if (shouldTrigger) {
          onAction(action)
        }
        return { handled: true, render: true }
      }

      if (event.type === 'click') {
        if (handledRelease) {
          handledRelease = false
          return { handled: true, render: false }
        }
        if (event.button !== 'left') {
          return undefined
        }
        const hit = hitTest(event.x, event.y)
        if (!hit) {
          return undefined
        }
        onAction(hit)
        return { handled: true, render: true }
      }

      return undefined
    },

    invalidate,
  }

  return component
}
