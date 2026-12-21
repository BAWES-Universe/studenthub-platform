import assert from 'node:assert/strict'
import { test } from 'node:test'
import { commit, projection } from '../src/adapter.tsx'
import {
  adminOrgs,
  adminPeople,
  changeAccess,
  createInvitation,
  matches,
  orgCode,
  permissions,
  rootId,
  storesFor,
} from '../src/adminData.tsx'
import { fixtures, type T } from '../src/model.tsx'

test('All 535 contexts have stable identifiers, localized search, and a path to StudentHub', () => {
  const data = fixtures()
  const organizations = adminOrgs(data)
  assert.equal(organizations.length, 535)
  assert.equal(new Set(organizations.map((row) => orgCode(row.id))).size, 535)
  assert.equal(organizations[rootId].parent, null)
  for (const row of organizations) {
    let current = row
    const visited = new Set<number>()
    while (current.parent !== null) {
      assert.ok(!visited.has(current.id))
      visited.add(current.id)
      current = organizations[current.parent]
    }
    assert.equal(current.id, rootId)
  }
  const hit = organizations.filter((row) => matches('ORG ٥٣٤', orgCode(row.id)))
  assert.equal(hit.length, 1)
  assert.equal(hit[0].id, 533)
  assert.equal(hit[0].parent, 11)
  assert.ok(matches('المهبوله', hit[0].ar))
  assert.ok(matches('Juno', hit[0].name))
  assert.equal(storesFor(data, hit[0].id)[0].name, 'Mahboula')
  assert.ok(!matches('unknown location', hit[0].ar))
})

test('Scoped delegate revocation affects the next read and cannot be replayed or broadened', () => {
  const base = fixtures()
  const member = adminPeople(base)[0]
  assert.equal(member.org, 0)
  assert.equal(member.store, 0)
  assert.ok(projection(base, 'delegate').jobs.length)
  assert.equal(projection(base, 'admin').jobs.length, 0)
  for (const forged of [
    { ...member, store: 1 },
    { ...member, org: 1 },
    { ...member, scope: 'manager' as const },
  ]) {
    assert.equal(
      commit(base, 'admin', 'Ali', 'Revoke', (d) => changeAccess(d, forged, 'review')),
      base,
    )
  }
  assert.equal(
    commit(base, 'admin', 'Ali', 'Revoke', (d) => changeAccess(d, member, '  ')),
    base,
  )
  assert.equal(
    commit(base, 'owner', 'Dana', 'Revoke', (d) => changeAccess(d, member, 'review')),
    base,
  )
  const revoked = commit(base, 'admin', 'Ali', 'Revoke', (d) => changeAccess(d, member, 'review'))
  assert.equal(revoked.audit[0].actor, 'Ali')
  assert.equal(adminPeople(revoked)[0].state, 'revoked')
  assert.equal(projection(revoked, 'delegate').jobs.length, 0)
  assert.equal(projection(revoked, 'owner').adminExtra, undefined)
  assert.equal(
    commit(revoked, 'admin', 'Ali', 'Replay', (d) => changeAccess(d, member, 'review')),
    revoked,
  )
  const restored = commit(revoked, 'admin', 'Ali', 'Restore', (d) =>
    changeAccess(d, adminPeople(revoked)[0], 'reviewed'),
  )
  assert.ok(projection(restored, 'delegate').jobs.length)
  assert.equal(projection({ ...restored, branch: 1 }, 'delegate').jobs.length, 0)
})

test('Invitation rejects missing targets and duplicates, remains pending and cannot be restored after cancellation', () => {
  const base = fixtures()
  const invite = (org: number, store: number | null) =>
    commit(base, 'admin', 'Ali', 'Invite', (d) => createInvitation(d, 'Sami Ahmad', org, 'delegate', store))
  for (const attempt of [invite(rootId, null), invite(0, null), invite(0, 99), invite(709, 0)])
    assert.equal(attempt, base)
  const invited = invite(0, 1)
  const record = adminPeople(invited).at(-1)!
  assert.equal(record.state, 'pending')
  assert.equal(record.store, 1)
  assert.equal(
    commit(invited, 'admin', 'Ali', 'Duplicate', (d) => createInvitation(d, 'SAMI AHMAD', 0, 'delegate', 1)),
    invited,
  )
  const cancelled = commit(invited, 'admin', 'Ali', 'Cancel', (d) => changeAccess(d, record, 'changed'))
  const current = adminPeople(cancelled)[record.id]
  assert.equal(current.state, 'revoked')
  assert.equal(
    commit(cancelled, 'admin', 'Ali', 'Restore', (d) => changeAccess(d, current, 'changed')),
    cancelled,
  )
})

test('Delegation never includes payroll, billing or time approval', () => {
  const en: T = (label) => label
  const rights = Object.fromEntries(permissions('delegate', en))
  assert.equal(rights['Draft staffing requests'], true)
  assert.equal(rights['Prepare timesheets'], true)
  assert.equal(rights['Approve hours at own store'], false)
  assert.equal(rights['View billing'], false)
  assert.equal(rights['Approve payroll'], false)
})
