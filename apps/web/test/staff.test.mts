import assert from 'node:assert/strict'
import test from 'node:test'
import { commit, projection } from '../src/adapter.tsx'
import { fixtures, makeJob } from '../src/model.tsx'
import { card, createCover, permitted, projectStaff, writeHistory } from '../src/staffRecords.tsx'

test('Staff · rerouting cuts off recruiter decisions, including decisions on an open applicant', () => {
  const job = makeJob(1)
  job.stage = 'applied'
  const shortlist = { type: 'change', kind: 'shortlist' } as const
  const offer = { type: 'change', kind: 'offer' } as const
  assert.equal(permitted('recruiter', job, {}, shortlist), false)
  job.assigned = true
  assert.equal(permitted('recruiter', job, {}, shortlist), true)
  assert.equal(permitted('ops', job, {}, shortlist), false)
  assert.equal(permitted('support', job, {}, shortlist), false)
  assert.equal(permitted('recruiter', job, {}, offer), false)
  job.stage = 'shortlisted'
  assert.equal(permitted('recruiter', job, {}, offer), true)
  job.assigned = false
  assert.equal(permitted('recruiter', job, {}, offer), false)
  job.assigned = true
  job.status = 'closed'
  assert.equal(permitted('recruiter', job, {}, offer), false)
})

test('Staff · attendance review requires approval, positive hours and a placed worker', () => {
  const job = makeJob(2)
  const verify = { type: 'change', kind: 'verify' } as const
  const review = { type: 'change', kind: 'recheck' } as const
  job.hours = 4
  job.shift = 'approved'
  assert.equal(permitted('ops', job, {}, verify), false)
  job.stage = 'placed'
  assert.equal(permitted('ops', job, {}, verify), true)
  assert.equal(permitted('recruiter', job, {}, verify), false)
  assert.equal(permitted('support', job, {}, verify), false)
  job.hours = 0
  assert.equal(permitted('ops', job, {}, verify), false)
  job.hours = 6
  job.shift = 'submitted'
  assert.equal(permitted('ops', job, {}, review), true)
  for (const state of ['submitted', 'correction', 'verified', 'absent'] as const) {
    job.shift = state
    assert.equal(permitted('ops', job, {}, verify), false)
  }
  job.shift = 'verified'
  assert.equal(permitted('ops', job, {}, review), false)
})

test('Staff · contact, case and attendance notes stay with their teams', () => {
  const data = fixtures()
  const job = data.jobs[0]
  writeHistory(data, job, 'A', { type: 'case', owner: 'finance', change: 'escalate' }, 'case')
  writeHistory(data, job, 'B', { type: 'contact', channel: 'phone', outcome: 'missed' }, 'contact')
  const log = writeHistory(data, job, 'C', { type: 'change', kind: 'correct' }, 'time')
  assert.deepEqual(
    projectStaff(log, 'recruiter').history?.map((e) => e.note),
    ['contact'],
  )
  assert.deepEqual(
    projectStaff(log, 'support').history?.map((e) => e.note),
    ['case'],
  )
  assert.deepEqual(
    projectStaff(log, 'ops').history?.map((e) => e.note),
    ['time'],
  )
  assert.deepEqual(projectStaff(log, 'owner'), {})
  assert.deepEqual(card(data, data.jobs[1]), {})
})

test('Staff · replacement is a single clean opening without the absent worker’s data', () => {
  const data = fixtures()
  const original = data.jobs.find((j) => j.shift === 'absent')!
  const before = data.jobs.length
  original.reason = 'Restricted'
  const state = writeHistory(data, original, 'A', { type: 'change', kind: 'replace' })
  createCover(data, original, state)
  createCover(data, original, state)
  assert.equal(data.jobs.length, before + 1)
  const j = data.jobs[0]
  assert.equal(j.id, state.replacement)
  assert.notEqual(j.id, original.id)
  assert.equal(j.count, 1)
  assert.equal(j.org, original.org)
  assert.equal(j.branch, original.branch)
  assert.equal(j.worker, '')
  assert.equal(j.reason, '')
  assert.equal(j.hours, 0)
  assert.equal(j.invoice, 'none')
  assert.equal(j.pay, 'none')
  assert.equal(permitted('ops', original, state, { type: 'change', kind: 'restore' }), false)
})

test('Staff · cover closes an open application, its notes and edits to the former recruiter', () => {
  const data = fixtures()
  const id = data.jobs.find((j) => j.assigned && j.stage === 'applied')!.id
  const logged = commit(data, 'recruiter', 'A', 'Follow up', (draft) => {
    const job = draft.jobs.find((j) => j.id === id)!
    writeHistory(draft, job, 'A', { type: 'contact', channel: 'meeting', outcome: 'followup' }, 'private')
  })
  assert.equal(projection(logged, 'recruiter').staffExtra?.[id].history?.[0].note, 'private')
  assert.deepEqual(projection(logged, 'ops').staffExtra?.[id].history, [])
  const reassigned = commit(logged, 'ops', 'B', 'Assign cover', (draft) => {
    const job = draft.jobs.find((j) => j.id === id)!
    job.assigned = false
    writeHistory(draft, job, 'B', { type: 'change', kind: 'cover' }).away = true
  })
  const view = projection(reassigned, 'recruiter')
  assert.equal(
    view.jobs.some((j) => j.id === id),
    false,
  )
  assert.equal(view.staffExtra?.[id], undefined)
  const stale = commit(reassigned, 'recruiter', 'A', 'Shortlist', (draft) => {
    draft.jobs.find((j) => j.id === id)!.stage = 'shortlisted'
  })
  assert.equal(stale, reassigned)
})

test('Staff · Yousef can work a request Mariam handed to cover', () => {
  const data = fixtures()
  const id = data.jobs.find((j) => j.assigned && j.stage === 'applied')!.id
  const covered = commit(data, 'ops', 'B', 'Assign cover', (draft) => {
    const job = draft.jobs.find((j) => j.id === id)!
    job.assigned = false
    const state = writeHistory(draft, job, 'B', { type: 'change', kind: 'cover' })
    state.away = true
    state.coveredBy = 'yousef'
  })
  const job = covered.jobs.find((j) => j.id === id)!
  assert.equal(projection(covered, 'recruiter').jobs.some((j) => j.id === id), false)
  assert.equal(
    permitted('recruiter', job, { away: true, coveredBy: 'yousef' }, { type: 'change', kind: 'shortlist' }),
    true,
  )
  assert.equal(permitted('recruiter', job, { away: true }, { type: 'change', kind: 'shortlist' }), false)
  const mariam = commit(covered, 'recruiter', 'Mariam', 'Shortlist', (draft) => {
    draft.jobs.find((j) => j.id === id)!.stage = 'shortlisted'
  })
  assert.equal(mariam, covered)
  const yousefData = { ...covered, recruiterSeat: 'yousef' as const }
  assert.equal(projection(yousefData, 'recruiter').jobs.some((j) => j.id === id), true)
  const acted = commit(yousefData, 'recruiter', 'Yousef Ali', 'Shortlist', (draft) => {
    draft.jobs.find((j) => j.id === id)!.stage = 'shortlisted'
  })
  assert.equal(acted.jobs.find((j) => j.id === id)?.stage, 'shortlisted')
})
