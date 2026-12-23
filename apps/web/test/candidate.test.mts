import assert from 'node:assert/strict'
import test from 'node:test'
import { FixtureAdapter, projection } from '../src/adapter.tsx'
import { applyOnce, period, priority, publicJob, workedHours } from '../src/candidateActions.tsx'
import { currentWorker, fixtures, makeJob } from '../src/model.tsx'

test('Candidate · retrying a submission preserves one application, proof choice, and audit event', () => {
  const adapter = new FixtureAdapter()
  const id = adapter.read('worker').active
  const submit = (proof: boolean) =>
    adapter.write('worker', 'Candidate', 'Applied', (d) => {
      assert.equal(applyOnce(d, id, proof), proof ? 'applied' : 'duplicate')
    })
  assert.equal(submit(true), true)
  assert.equal(submit(false), false)
  const view = adapter.read('worker')
  const application = view.jobs.find((j) => j.id === id)!
  assert.equal(application.stage, 'applied')
  assert.equal(application.worker, currentWorker[0])
  assert.equal(application.workerAr, currentWorker[1])
  assert.equal(view.workerExtra?.evidence?.[id], true)
  assert.equal(view.audit.filter((entry) => entry.job === id).length, 1)
  assert.equal(adapter.read('recruiter').workerExtra?.evidence?.[id], true)
  assert.equal(adapter.read('owner').workerExtra, undefined)
})

test('Candidate · absent proof blocks an attachment while profile-only applications remain available', () => {
  for (const state of ['missing', 'offline'] as const) {
    const d = fixtures()
    d.document = state
    const job = d.jobs[0]
    assert.equal(applyOnce(d, job.id, true), 'missing')
    assert.equal(job.mine, false)
    assert.equal(job.stage, 'none')
    assert.equal(Object.hasOwn(d, 'workerExtra'), false)
    assert.equal(applyOnce(d, job.id, false), 'applied')
    assert.equal(d.workerExtra?.evidence?.[job.id], false)
    job.stage = 'withdrawn'
    assert.equal(applyOnce(d, job.id, false), 'duplicate')
    assert.equal(job.stage, 'withdrawn')
  }
})

test('Candidate · applying by link cannot claim a draft, a closed position or another application', () => {
  const d = fixtures()
  const job = d.jobs[0]
  assert.equal(applyOnce(d, 'unknown', true), 'unavailable')
  for (const state of ['draft', 'closed'] as const) {
    job.status = state
    assert.equal(publicJob(job), false)
    assert.equal(applyOnce(d, job.id, false), 'unavailable')
    assert.equal(
      projection(d, 'worker').jobs.some((j) => j.id === job.id),
      false,
    )
  }
  job.status = 'filling'
  job.stage = 'offered'
  assert.equal(applyOnce(d, job.id, false), 'unavailable')
  assert.equal(
    projection(d, 'worker').jobs.some((j) => j.id === job.id),
    false,
  )
  job.stage = 'none'
  assert.equal(applyOnce(d, job.id, false), 'applied')
})

test('Candidate · personal records stay private and proof only follows the assigned application', () => {
  const d = fixtures()
  const a = makeJob(1),
    b = makeJob(2)
  d.jobs = [a, b]
  a.assigned = true
  d.workerExtra = { bio: 'Private profile', saved: [a.id], reports: { [b.id]: 'My note' } }
  for (const j of d.jobs) assert.equal(applyOnce(d, j.id, true), 'applied')
  assert.deepEqual(projection(d, 'recruiter').workerExtra, { evidence: { [a.id]: true } })
  a.assigned = false
  assert.deepEqual(projection(d, 'recruiter').workerExtra, { evidence: {} })
  for (const role of [
    'owner',
    'delegate',
    'ops',
    'support',
    'payroll',
    'approver',
    'billing',
    'admin',
  ] as const) {
    assert.equal(projection(d, role).workerExtra, undefined)
  }
  a.stage = 'placed'
  a.shift = 'verified'
  a.hours = 4.75
  a.pay = 'paid'
  a.invoice = 'issued'
  a.support = 'open'
  a.issue = 'Private support note'
  a.received = 500
  a.credit = 100
  a.dispute = 'Private billing note'
  const row = projection(d, 'worker').jobs[0]
  assert.equal(row.pay, 'paid')
  assert.equal(row.rate, a.rate)
  assert.equal(row.bankReady, false)
  assert.equal(row.invoice, 'none')
  assert.equal(row.billRate, 0)
  assert.equal(row.received, 0)
  assert.equal(row.credit, 0)
  assert.equal(row.dispute, '')
  assert.equal(row.support, 'open')
  assert.equal(row.issue, '')
})

test('Candidate · the home shortcut prioritizes active work, then offers, then unsettled payments', () => {
  const d = fixtures()
  const a = makeJob(1),
    b = makeJob(2),
    c = makeJob(3)
  d.jobs = [a, b, c]
  for (const job of d.jobs) job.mine = true
  d.active = b.id
  a.stage = b.stage = 'offered'
  c.stage = 'placed'
  c.shift = 'working'
  assert.deepEqual(priority(d), { id: c.id, screen: 'shifts', count: 1 })
  c.shift = 'verified'
  c.late = true
  assert.deepEqual(priority(d), { id: b.id, screen: 'applications', count: 2 })
  a.status = 'closed'
  b.mine = false
  assert.deepEqual(priority(d), { id: c.id, screen: 'mypay', count: 1 })
  for (const state of ['paid', 'reconciled'] as const) {
    c.pay = state
    assert.equal(priority(d), undefined)
  }
  c.late = false
  c.pay = 'failed'
  assert.equal(priority(d)?.screen, 'mypay')
})

test('Candidate · scheduled duration keeps fractional hours across midnight', () => {
  const job = makeJob(1)
  job.start = '09:15'
  job.end = '13:45'
  assert.equal(period(job), 4.5)
  job.start = '21:30'
  job.end = '02:15'
  assert.equal(period(job), 4.75)
})

test('Candidate · hours accept Arabic and Latin decimal input in quarter-hour steps', () => {
  assert.equal(workedHours('٤٫٧٥'), 4.75)
  assert.equal(workedHours('5,25'), 5.25)
  assert.equal(workedHours('٠٫٢٥'), 0.25)
  assert.equal(workedHours('24.00'), 24)
  for (const value of ['', '١٫٨', '3e0', '-1', '0', '24.25', '9.0.5']) {
    assert.ok(Number.isNaN(workedHours(value)))
  }
})
