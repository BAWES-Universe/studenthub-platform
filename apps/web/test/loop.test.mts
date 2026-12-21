import assert from 'node:assert/strict'
import test from 'node:test'
import { commit, projection } from '../src/adapter.tsx'
import { fixtures } from '../src/model.tsx'
import {
  DEMO_REQUEST,
  NOOR_ID,
  acceptInvitation,
  conflicts,
  declineInvitation,
  searchPeople,
  sendInvites,
  signContract,
  withdrawInvitation,
} from '../src/loop.tsx'

const en = (value: string) => value

test('Candidate search matches availability, place, skills and licence', () => {
  const people = fixtures().loop.people
  const found = searchPeople(people, {
    q: 'Noor Salem',
    availability: 'active',
    governorate: 'Hawalli',
    area: 'Salmiya',
    university: 'Kuwait University',
    nationality: 'Kuwaiti',
    gender: 'female',
    license: 'no',
    skill: 'Barista',
    assignment: 'available',
  })
  assert.deepEqual(found.map((p) => p.id), [NOOR_ID])
  assert.equal(searchPeople(people, { q: 'Noor Salem', license: 'yes' }).length, 0)
  assert.equal(searchPeople(people, { availability: 'unavailable' }).every((p) => p.availability === 'unavailable'), true)
})

test('An invitation becomes a placement and a signed contract on the same request', () => {
  const data = fixtures()
  const invited = commit(data, 'recruiter', 'Mariam Hassan', 'Invite', (draft) => {
    const job = draft.jobs.find((j) => j.id === DEMO_REQUEST)!
    const result = sendInvites(draft, [NOOR_ID], job, 'hourly', en)
    assert.deepEqual(result.blocked, [])
    assert.equal(result.sent.length, 1)
  })
  const invitation = invited.loop.invitations[0]
  assert.equal(invitation.personId, NOOR_ID)
  assert.equal(invitation.jobId, DEMO_REQUEST)
  assert.equal(invitation.status, 'sent')
  const blocked = commit(invited, 'recruiter', 'Mariam Hassan', 'Second invite', (draft) => {
    const job = draft.jobs.find((j) => j.id === DEMO_REQUEST)!
    const result = sendInvites(draft, ['P-2401'], job, 'hourly', en)
    assert.equal(result.sent.length, 0)
    assert.deepEqual(result.blocked, ['P-2401'])
  })
  assert.equal(blocked, invited)
  const accepted = commit(invited, 'worker', 'Noor Salem', 'Accept', (draft) => {
    assert.equal(acceptInvitation(draft, invitation.id), true)
  })
  const placed = accepted.jobs.find((j) => j.id === DEMO_REQUEST)!
  assert.equal(placed.stage, 'placed')
  assert.equal(placed.mine, true)
  assert.equal(placed.worker, 'Noor Salem')
  assert.equal(placed.assigned, true)
  const contract = accepted.loop.contracts.find((c) => c.jobId === DEMO_REQUEST)!
  assert.equal(contract.id, 'CTR-1042')
  assert.equal(contract.status, 'sent')
  assert.equal(contract.payModel, 'hourly')
  const signed = commit(accepted, 'worker', 'Noor Salem', 'Sign', (draft) => {
    assert.equal(signContract(draft, contract.id), true)
  })
  assert.equal(signed.loop.contracts.find((c) => c.id === 'CTR-1042')?.status, 'active')
  const owner = projection(signed, 'owner')
  assert.equal(owner.loop.contracts.find((c) => c.id === 'CTR-1042')?.workerRate, 0)
  assert.equal(owner.loop.invitations.find((i) => i.jobId === DEMO_REQUEST)?.status, 'accepted')
  assert.equal(owner.loop.invitations.find((i) => i.jobId === DEMO_REQUEST)?.workerRate, 0)
  assert.ok((owner.loop.contracts.find((c) => c.id === 'CTR-1042')?.billRate ?? 0) > 0)
  const ops = projection(signed, 'ops')
  assert.equal(ops.loop.invitations.find((i) => i.jobId === DEMO_REQUEST)?.status, 'accepted')
})

test('Decline and withdraw release the request without creating a placement', () => {
  const data = fixtures()
  const invite = (actor: string) =>
    commit(data, 'recruiter', actor, 'Invite', (draft) => {
      const job = draft.jobs.find((j) => j.id === DEMO_REQUEST)!
      sendInvites(draft, [NOOR_ID], job, 'fixed-price', en)
    })
  const declinedFrom = invite('Mariam Hassan')
  const declined = commit(declinedFrom, 'worker', 'Noor Salem', 'Decline', (draft) => {
    assert.equal(declineInvitation(draft, draft.loop.invitations[0].id), true)
  })
  assert.equal(declined.loop.invitations[0].status, 'declined')
  assert.equal(declined.jobs.find((j) => j.id === DEMO_REQUEST)?.stage, 'none')
  assert.equal(declined.loop.contracts.some((c) => c.jobId === DEMO_REQUEST), false)
  const withdrawnFrom = invite('Mariam Hassan')
  const withdrawn = commit(withdrawnFrom, 'recruiter', 'Mariam Hassan', 'Withdraw', (draft) => {
    assert.equal(withdrawInvitation(draft, draft.loop.invitations[0].id), true)
  })
  assert.equal(withdrawn.loop.invitations[0].status, 'withdrawn')
  const missing = fixtures().loop.people.find((p) => p.documents === 'missing' && p.assignment !== 'inactive')!
  const job = data.jobs.find((j) => j.id === DEMO_REQUEST)!
  assert.ok(conflicts(data, missing, job, en).some((reason) => reason.includes('document')))
})
