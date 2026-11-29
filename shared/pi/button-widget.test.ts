import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { Theme } from '@earendil-works/pi-coding-agent'
import type { TuiMouseEvent } from '@earendil-works/pi-tui'

import { createButtonWidget } from './button-widget.ts'
import type { WidgetButton } from './button-widget.ts'

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  inverse: (text: string) => `<inv>${text}</inv>`,
} as unknown as Theme

const BUTTONS: readonly WidgetButton<'open' | 'dismiss'>[] = [
  { action: 'open', label: '[ Open ]', primary: true },
  { action: 'dismiss', label: '[ Dismiss ]' },
]

function mouseEvent(type: TuiMouseEvent['type'], x: number, y: number, width = 40): TuiMouseEvent {
  return {
    type,
    button: 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height: 24,
    shift: false,
    alt: false,
    ctrl: false,
  }
}

function setup() {
  const actions: string[] = []
  const widget = createButtonWidget({
    theme,
    buttons: BUTTONS,
    renderBody: () => ['body line'],
    onAction: action => actions.push(action),
  })
  assert.ok(widget.handleMouse, 'widget must implement handleMouse')
  const handleMouse = widget.handleMouse.bind(widget)
  const lines = widget.render(40)
  const rowIndex = lines.findIndex(line => line.includes('[ Open ]'))
  const row = lines[rowIndex]
  const openStart = row.indexOf('[ Open ]')
  const dismissStart = row.indexOf('[ Dismiss ]')
  return { widget, actions, rowIndex, openStart, dismissStart, handleMouse }
}

test('renders body and both buttons on the last row', () => {
  const { widget, rowIndex } = setup()
  const lines = widget.render(40)
  assert.equal(rowIndex, lines.length - 1)
  assert.match(lines[0], /body line/)
})

test('press and release on a button fires its action', () => {
  const { widget, actions, rowIndex, openStart, handleMouse } = setup()
  handleMouse(mouseEvent('press', openStart + 1, rowIndex))
  handleMouse(mouseEvent('release', openStart + 1, rowIndex))
  assert.deepEqual(actions, ['open'])
})

test('press and release on the second button fires its action', () => {
  const { widget, actions, rowIndex, dismissStart, handleMouse } = setup()
  handleMouse(mouseEvent('press', dismissStart + 1, rowIndex))
  handleMouse(mouseEvent('release', dismissStart + 1, rowIndex))
  assert.deepEqual(actions, ['dismiss'])
})

test('release outside the button does not fire', () => {
  const { widget, actions, rowIndex, openStart, handleMouse } = setup()
  handleMouse(mouseEvent('press', openStart + 1, rowIndex))
  handleMouse(mouseEvent('release', 0, rowIndex))
  assert.deepEqual(actions, [])
})

test('drag off the button then release does not fire', () => {
  const { widget, actions, rowIndex, openStart, handleMouse } = setup()
  handleMouse(mouseEvent('press', openStart + 1, rowIndex))
  handleMouse(mouseEvent('drag', 0, rowIndex))
  handleMouse(mouseEvent('release', 0, rowIndex))
  assert.deepEqual(actions, [])
})

test('the synthetic click after a release is swallowed', () => {
  const { widget, actions, rowIndex, openStart, handleMouse } = setup()
  handleMouse(mouseEvent('press', openStart + 1, rowIndex))
  handleMouse(mouseEvent('release', openStart + 1, rowIndex))
  handleMouse(mouseEvent('click', openStart + 1, rowIndex))
  assert.deepEqual(actions, ['open'])
})

test('a plain click fires the action', () => {
  const { widget, actions, rowIndex, dismissStart, handleMouse } = setup()
  handleMouse(mouseEvent('click', dismissStart + 1, rowIndex))
  assert.deepEqual(actions, ['dismiss'])
})

test('pressing shows the pressed state and releasing clears it', () => {
  const { widget, rowIndex, openStart, handleMouse } = setup()
  const before = widget.render(40)[rowIndex]
  assert.equal(before.includes('<inv>'), false)
  handleMouse(mouseEvent('press', openStart + 1, rowIndex))
  const pressed = widget.render(40)[rowIndex]
  assert.ok(pressed.includes('<inv>'))
  handleMouse(mouseEvent('release', openStart + 1, rowIndex))
  const after = widget.render(40)[rowIndex]
  assert.equal(after.includes('<inv>'), false)
})

test('a non-left button press is ignored', () => {
  const { widget, actions, rowIndex, openStart, handleMouse } = setup()
  const event = { ...mouseEvent('press', openStart + 1, rowIndex), button: 'right' as const }
  handleMouse(event)
  handleMouse(mouseEvent('release', openStart + 1, rowIndex))
  assert.deepEqual(actions, [])
})
