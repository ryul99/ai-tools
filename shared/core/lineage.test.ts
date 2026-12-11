import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  canReadLineage,
  canWriteLineage,
  childLineage,
  parseLineage,
  rootLineage,
  sameLineage,
} from '../../plugins/okf-wiki-handoff/lib/core/lineage.ts'

test('rootLineage creates a valid root identity', () => {
  const lineage = rootLineage('pi', 'root-session')

  assert.deepEqual(lineage, {
    version: 1,
    host: 'pi',
    session_id: 'root-session',
    root_session_id: 'root-session',
    ancestor_session_ids: [],
    transcript: { kind: 'pi', session_id: 'root-session' },
  })
  assert.equal(sameLineage(lineage, parseLineage(lineage)!), true)
})

test('childLineage snapshots the full ancestor chain', () => {
  const root = rootLineage('claude', 'root')
  const child = childLineage(root, 'child', { kind: 'claude', session_id: 'root', agent_id: 'child' })
  const grandchild = childLineage(child, 'grandchild', {
    kind: 'claude',
    session_id: 'root',
    agent_id: 'grandchild',
  })

  assert.deepEqual(child.ancestor_session_ids, ['root'])
  assert.deepEqual(grandchild.ancestor_session_ids, ['root', 'child'])
  assert.equal(grandchild.root_session_id, 'root')
  assert.equal(grandchild.parent_session_id, 'child')
})

test('parseLineage rejects malformed and inconsistent identities', () => {
  const valid = rootLineage('pi', 'root')

  assert.equal(parseLineage({ ...valid, version: 2 }), undefined)
  assert.equal(parseLineage({ ...valid, session_id: '' }), undefined)
  assert.equal(parseLineage({ ...valid, session_id: ' root ' }), undefined)
  assert.equal(parseLineage({ ...valid, root_session_id: 'other' }), undefined)
  assert.equal(parseLineage({ ...valid, ancestor_session_ids: ['root'] }), undefined)
  assert.equal(parseLineage({ ...valid, transcript: { kind: 'claude', session_id: 'root' } }), undefined)
  assert.equal(parseLineage({
    ...valid,
    session_id: 'child',
    parent_session_id: 'root',
    ancestor_session_ids: ['other', 'root'],
  }), undefined)
  assert.equal(parseLineage({
    ...valid,
    session_id: 'child',
    parent_session_id: 'root',
    ancestor_session_ids: ['root', 'root'],
  }), undefined)
})

test('lineage access isolates ancestors and siblings within a graph but permits other graphs', () => {
  const root = rootLineage('pi', 'root')
  const left = childLineage(root, 'left', { kind: 'pi', session_id: 'left' })
  const right = childLineage(root, 'right', { kind: 'pi', session_id: 'right' })
  const grandchild = childLineage(left, 'grandchild', { kind: 'pi', session_id: 'grandchild' })
  const otherRoot = rootLineage('pi', 'other-root')
  const otherChild = childLineage(otherRoot, 'other-child', { kind: 'pi', session_id: 'other-child' })

  assert.equal(canReadLineage(root, root), true)
  assert.equal(canReadLineage(root, left), true)
  assert.equal(canReadLineage(root, grandchild), true)
  assert.equal(canReadLineage(left, left), true)
  assert.equal(canReadLineage(left, grandchild), true)
  assert.equal(canReadLineage(left, root), false)
  assert.equal(canReadLineage(left, right), false)
  assert.equal(canReadLineage(grandchild, left), false)
  assert.equal(canReadLineage(left, otherRoot), true)
  assert.equal(canReadLineage(left, otherChild), true)
  assert.equal(canReadLineage(otherChild, root), true)
  assert.equal(canReadLineage(otherChild, left), true)

  assert.equal(canWriteLineage(root, root), true)
  assert.equal(canWriteLineage(root, left), false)
  assert.equal(canWriteLineage(left, root), false)
  assert.equal(canWriteLineage(left, otherRoot), false)
})
