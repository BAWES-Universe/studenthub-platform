import assert from 'node:assert/strict'
import { test } from 'node:test'
import { produce } from 'immer'
import { fixtures, makeJob, type Data, type Role } from '../src/model.tsx'
import {
  actionsFor,
  billingProjection,
  canReadInvoice,
  invoiceInfo,
  postInvoice,
  readFils,
  type PostingInput,
} from '../src/billingLedger.tsx'

function setup() {
  const j = makeJob(1200)
  j.stage = 'placed'
  j.shift = 'verified'
  j.hours = 5.5
  j.billRate = 5125
  j.rate = 3000
  const d: Data = { ...fixtures(), jobs: [j], active: j.id }
  const post = (role: Role, input: PostingInput) => postInvoice(d, j.id, role, 'Actor', input)
  const issue = () => {
    for (const kind of ['draft', 'review', 'issue'] as const) assert.equal(post('billing', { kind }), true)
  }
  return { j, d, post, issue }
}

test('Billing requires verified time, freezes client terms and never totals worker wages', () => {
  const { d, j, post } = setup()
  j.shift = 'approved'
  assert.equal(post('billing', { kind: 'draft' }), false)
  j.shift = 'verified'
  assert.equal(post('owner', { kind: 'draft' }), false)
  assert.equal(post('billing', { kind: 'draft' }), true)
  assert.equal(post('billing', { kind: 'issue' }), false)
  assert.equal(post('billing', { kind: 'review' }), true)
  j.hours = 6
  assert.equal(post('billing', { kind: 'issue' }), false)
  j.hours = 5.5
  j.rate = 2000
  assert.equal(post('billing', { kind: 'issue' }), true)
  assert.equal(post('billing', { kind: 'issue' }), false)
  j.hours = 4
  j.billRate = 4700
  const v = invoiceInfo(d, j)
  assert.equal(v.gross, 28188)
  assert.equal(v.age, 0)
  assert.equal(v.dueDate, '2027-01-05')
})

test('Employer, payment ledger and payroll can progress separately, including part payments and disputes', () => {
  const { d, j, post, issue } = setup()
  issue()
  assert.equal(post('owner', { kind: 'ack' }), true)
  assert.equal(post('owner', { kind: 'ack' }), false)
  const first = { reference: 'AA-134', amount: 12345 }
  assert.equal(post('owner', { kind: 'report', ...first }), true)
  assert.equal(post('billing', { kind: 'receive', ...first, amount: 1 }), false)
  assert.equal(j.received, 0)
  assert.equal(post('owner', { kind: 'receive', ...first }), false)
  assert.equal(post('billing', { kind: 'receive', ...first }), true)
  assert.equal(post('billing', { kind: 'receive', ...first }), false)
  assert.equal(j.invoice, 'partial')
  assert.equal(post('billing', { kind: 'match' }), true)
  assert.equal(post('billing', { kind: 'match' }), false)
  assert.equal(post('billing', { kind: 'receive', ...first, reference: 'aa-134' }), false)
  assert.equal(invoiceInfo(d, j).due, 15843)
  assert.equal(post('owner', { kind: 'dispute', note: 'Check the final hour' }), true)
  assert.equal(post('billing', { kind: 'receive', reference: 'BB-252', amount: 1 }), false)
  assert.equal(post('billing', { kind: 'credit', amount: 15844, note: 'Too much' }), false)
  assert.equal(post('owner', { kind: 'credit', amount: 5000, note: 'Change' }), false)
  assert.equal(post('billing', { kind: 'credit', amount: 5125, note: 'One hour credited' }), true)
  assert.equal(post('billing', { kind: 'credit', amount: 5125, note: 'One hour credited' }), false)
  assert.equal(invoiceInfo(d, j).due, 10718)
  assert.equal(invoiceInfo(d, j).events.at(-1)?.reference, 'CN-R-1200-1')
  assert.equal(post('billing', { kind: 'receive', amount: 10718, reference: 'BB-252' }), true)
  assert.equal(invoiceInfo(d, j).settled, false)
  assert.equal(post('billing', { kind: 'match' }), true)
  assert.equal(j.invoice, 'reconciled')
  assert.equal(j.pay, 'none')
  assert.equal(post('owner', { kind: 'confirm' }), true)
  assert.equal(post('owner', { kind: 'confirm' }), false)
  assert.equal(invoiceInfo(d, j).confirmed, true)
  const paidWorker = setup()
  paidWorker.j.pay = 'paid'
  paidWorker.issue()
  assert.equal(invoiceInfo(paidWorker.d, paidWorker.j).due, 28188)
  assert.equal(paidWorker.j.pay, 'paid')
})

test('Employer projections exclude other contexts, internal drafts, payroll and revoked actors', () => {
  const { d, j, post } = setup()
  assert.equal(post('billing', { kind: 'draft' }), true)
  assert.equal(canReadInvoice(d, j, 'owner'), false)
  assert.deepEqual(billingProjection(d, 'owner')?.records, {})
  assert.equal(post('billing', { kind: 'review' }), true)
  assert.equal(post('billing', { kind: 'issue' }), true)
  assert.equal(canReadInvoice(d, j, 'owner'), true)
  assert.equal(billingProjection(d, 'owner')?.records[j.id].events.length, 1)
  assert.equal(
    /Actor|bank|worker|payroll|adjustment|3000/i.test(JSON.stringify(billingProjection(d, 'owner'))),
    false,
  )
  for (const role of ['delegate', 'worker', 'recruiter', 'support', 'admin', 'payroll'] as const) {
    assert.equal(billingProjection(d, role), undefined)
    assert.deepEqual(actionsFor(d, j, role), [])
  }
  d.branch = 1
  assert.equal(canReadInvoice(d, j, 'owner'), false)
  assert.deepEqual(billingProjection(d, 'owner')?.records, {})
  d.branch = 0
  d.org = 1
  assert.equal(post('owner', { kind: 'ack' }), false)
  d.org = 0
  d.revoked.push('owner')
  assert.equal(post('owner', { kind: 'ack' }), false)
  assert.equal(billingProjection(d, 'owner'), undefined)
})

test('Revoking the assistant keeps manual billing access', () => {
  const { d, j, post, issue } = setup()
  d.revoked.push('billing')
  assert.equal(canReadInvoice(d, j, 'billing'), true)
  issue()
  assert.equal(j.invoice, 'issued')
  assert.equal(billingProjection(d, 'billing')?.records[j.id].events.length, 3)
  assert.equal(post('owner', { kind: 'ack' }), true)
  d.revoked.push('owner')
  assert.equal(post('owner', { kind: 'report', reference: 'AA-134', amount: 100 }), false)
  assert.equal(billingProjection(d, 'owner'), undefined)
})

test('Integer fils and source activity remain stable across immutable state updates', () => {
  assert.equal(readFils('٣٫١٠٥'), 3105)
  assert.equal(readFils('4.999'), 4999)
  assert.equal(readFils('0.001'), 1)
  for (const x of ['1.9999', '1.0e3', '6..0', '-1', '1,000', 'Infinity']) assert.equal(readFils(x), 0)
  const { d, j, issue } = setup()
  issue()
  const after = produce(d, (draft) => {
    assert.equal(postInvoice(draft, j.id, 'owner', 'Owner', { kind: 'ack' }), true)
  })
  assert.equal(invoiceInfo(after, after.jobs[0]).ack, true)
  assert.equal(invoiceInfo(d, j).ack, false)
})

test('Shared adapter enforces branch visibility throughout a partial payment, credit and final reconciliation', async () => {
  const { FixtureAdapter } = await import('../src/adapter.tsx')
  const api = new FixtureAdapter()
  const initial = api.read('billing').jobs.find((x) => x.org === 0 && x.branch === 0 && x.invoice === 'none')!
  assert.ok(initial)
  const id = initial.id
  const post = (role: Role, input: PostingInput) =>
    api.write(role, role, input.kind, (draft) => {
      postInvoice(draft, id, role, role, input)
    })
  const view = (role: Role) => api.read(role).jobs.find((x) => x.id === id)
  const amount = invoiceInfo(api.read('billing'), initial).gross
  assert.equal(post('billing', { kind: 'draft' }), true)
  assert.equal(view('owner')?.invoice, 'none')
  assert.equal(post('billing', { kind: 'review' }), true)
  assert.equal(post('billing', { kind: 'issue' }), true)
  assert.equal(view('owner')?.rate, 0)
  assert.equal(view('owner')?.pay, 'none')
  assert.equal(view('owner')?.invoice, 'issued')
  assert.equal(view('delegate')?.invoice, 'none')
  assert.equal(post('delegate', { kind: 'ack' }), false)
  api.switchBranch(0, 1)
  assert.equal(view('owner'), undefined)
  assert.equal(api.read('owner').billingExtra?.records[id], undefined)
  assert.equal(post('owner', { kind: 'ack' }), false)
  api.switchBranch(0, 0)
  assert.equal(post('owner', { kind: 'ack' }), true)
  assert.equal(post('owner', { kind: 'report', amount: 1, reference: 'REF-01' }), true)
  assert.equal(post('billing', { kind: 'receive', amount: 1, reference: 'REF-01' }), true)
  assert.equal(post('billing', { kind: 'match' }), true)
  assert.equal(view('owner')?.invoice, 'partial')
  assert.equal(post('owner', { kind: 'dispute', note: 'Check hours' }), true)
  assert.equal(post('billing', { kind: 'credit', amount: 15, note: 'Adjustment' }), true)
  assert.equal(view('owner')?.credit, 15)
  assert.equal(post('billing', { kind: 'receive', amount: amount - 16, reference: 'REF-02' }), true)
  assert.equal(view('owner')?.invoice, 'paid')
  assert.equal(post('billing', { kind: 'match' }), true)
  assert.equal(post('owner', { kind: 'confirm' }), true)
  assert.equal(view('owner')?.invoice, 'reconciled')
  assert.equal(view('billing')?.pay, initial.pay)
})

test('Returned reports can be corrected and upheld disputes reopen the original balance', () => {
  const { j, d, post, issue } = setup()
  issue()
  assert.equal(post('owner', { kind: 'ack' }), true)
  assert.equal(post('owner', { kind: 'report', reference: 'A-000', amount: 1500 }), true)
  assert.equal(post('billing', { kind: 'returnReport', note: '   ' }), false)
  assert.equal(post('billing', { kind: 'returnReport', note: 'Check your reference' }), true)
  assert.equal(invoiceInfo(d, j).events.at(-1)?.note, 'Check your reference')
  assert.equal(invoiceInfo(d, j).due, 28188)
  assert.equal(post('owner', { kind: 'dispute', note: 'Check shift' }), true)
  assert.equal(post('billing', { kind: 'resolve', note: 'Source hours were correct' }), true)
  assert.equal(invoiceInfo(d, j).due, 28188)
  assert.equal(j.invoice, 'issued')
  assert.equal(post('owner', { kind: 'report', reference: 'A-001', amount: 28188 }), true)
  assert.equal(post('billing', { kind: 'receive', reference: 'A-001', amount: 28188 }), true)
  assert.equal(post('billing', { kind: 'match' }), true)
  assert.equal(j.invoice, 'reconciled')
})

test('Settlement via full credit keeps cash at zero and preserves the original invoice', () => {
  const { j, d, post, issue } = setup()
  issue()
  assert.equal(post('owner', { kind: 'dispute', note: 'Duplicate service line' }), true)
  assert.equal(post('billing', { kind: 'credit', amount: 28188, note: 'Duplicate' }), true)
  const v = invoiceInfo(d, j)
  assert.equal(v.due, 0)
  assert.equal(v.gross, 28188)
  assert.equal(v.settled, true)
  assert.equal(j.received, 0)
  assert.equal(post('billing', { kind: 'receive', reference: 'NO-01', amount: 1 }), false)
})
