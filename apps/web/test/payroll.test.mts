import { test } from 'node:test'
import assert from 'node:assert/strict'
import { produce } from 'immer'
import { fixtures } from '../src/model.tsx'
import { decimal, readPayroll, header, validDate } from '../src/salary-file.tsx'
import {
  initialEntry,
  prepareRun,
  recordStep,
  review,
  totalPay,
  available,
  readRecord,
} from '../src/payroll-engine.tsx'

const en = (a: string) => a
const ar = (_: string, b: string) => b
const data = fixtures()
const payable = data.jobs.filter((w) => w.shift === 'verified' && w.pay === 'none' && w.bankReady)
const first = payable[0]
const input = initialEntry(first)
const second = initialEntry(payable[1])

test('payroll · exact UTC calendar dates, Arabic decimal input and no partial parse', () => {
  assert.equal(validDate('2026-02-29'), false)
  assert.equal(validDate('2028-02-29'), true)
  assert.equal(validDate('2026-13-01'), false)
  assert.equal(decimal('٣٫١٢٥', 3), 3125)
  assert.equal(decimal('−۱۲٫۰۲۵', 3, true), -12025)
  assert.equal(decimal('-0.001', 3, true), -1)
  for (const invalid of ['10000.0006', '1e6', '3.00abc', '-1', '3,100', '0x1', 'Infinity'])
    assert.equal(decimal(invalid, 3), null)
})

test('payroll · CSV review including BOM, commas, quoted reasons and invalid files', () => {
  const row = Object.values(input).slice(0, -1).join(',')
  const valid = readPayroll('\uFEFF' + header + '\r\n' + row + ',"Review, ""bonus"" confirmed"', en)
  assert.deepEqual(valid.rows, [{ ...input, reason: 'Review, "bonus" confirmed' }])
  assert.deepEqual(valid.issues, [])
  for (const text of [
    '',
    header,
    'bad header\n' + row,
    header + '\n' + row + ',"open',
    header + '\nnope',
    header + '\n' + row + ',over,' + 'x'.repeat(65536),
  ]) {
    assert.ok(readPayroll(text, en).issues.length)
    assert.ok(readPayroll(text, ar).issues.length)
  }
})

test('payroll · all-or-nothing import, no duplicate, mismatched, bad date, unverified or unbanked line', () => {
  const held = data.jobs.find((w) => w.shift === 'verified' && !w.bankReady)!
  const unverified = data.jobs.find((w) => w.shift === 'submitted')!
  const before = structuredClone(data)
  for (const bad of [
    input,
    { ...second, rate: '999.000' },
    { ...second, hours: '23' },
    { ...second, period: '2027-03' },
    { ...second, adjustment: '4.000' },
    { ...second, effective: '2026-02-30' },
    { ...second, adjustment: '-9999.999', reason: 'negative' },
    initialEntry(held),
    initialEntry(unverified),
  ]) {
    assert.equal(prepareRun(data, [input, bad], true, 'payroll', 'A', en), false)
    assert.deepEqual(data, before)
  }
  assert.equal(prepareRun(data, [input], false, 'approver', 'B', en), false)
  assert.equal(prepareRun(data, [input], false, 'admin', 'C', en), false)
  const fresh = structuredClone(data)
  assert.equal(prepareRun(fresh, [input, second], true, 'payroll', 'A', en), true)
  const records = fresh.payrollExtra!.records
  assert.equal(records[input.placement].run, records[second.placement].run)
  assert.equal(prepareRun(fresh, [input], false, 'payroll', 'A', en), false)
})

test('payroll · adjustment provenance, outlier & late-period warnings', () => {
  const adjusted = {
    ...input,
    adjustment: '6.001',
    source: 'EV-07',
    reason: 'Travel',
    effective: '2027-01-01',
  }
  assert.equal(review([adjusted], data.jobs, en)[0].flags.length, 2)
  const fresh = structuredClone(data)
  assert.ok(prepareRun(fresh, [adjusted], false, 'payroll', 'A', en))
  assert.equal(totalPay(fresh.jobs.find((j) => j.id === first.id)!), totalPay(first) + 6001)
  assert.equal(fresh.payrollExtra?.records[first.id]?.entry.source, 'EV-07')
})

test('payroll · distinct stages, rejected replays, independent signoff and linked reversal', () => {
  let state = produce(data, (draft) => {
    assert.ok(prepareRun(draft, [input], false, 'payroll', 'A', en))
  })
  const id = first.id
  function step(
    action: Parameters<typeof recordStep>[2],
    expected: string,
    role: 'payroll' | 'approver' = 'payroll',
    actor = 'A',
    ok = true,
  ) {
    state = produce(state, (draft) => {
      assert.equal(recordStep(draft, id, action, role, actor, 'Reference', en), ok)
    })
    const w = state.jobs.find((j) => j.id === id)!
    assert.equal(w.pay, expected)
    assert.equal(w.invoice, first.invoice)
  }
  step('approve', 'prepared', 'payroll', 'A', false)
  step('approve', 'prepared', 'approver', 'A', false)
  step('approve', 'approved', 'approver', 'B')
  step('dispatch', 'approved', 'payroll', 'A', false)
  step('ready', 'ready')
  step('dispatch', 'dispatched')
  step('dispatch', 'dispatched', 'payroll', 'A', false)
  step('acknowledge', 'paid')
  step('reconcile', 'reconciled')
  step('requestReversal', 'reconciled')
  step('reverse', 'reconciled', 'payroll', 'A', false)
  step('reverse', 'reconciled', 'approver', 'A', false)
  step('reverse', 'reversed', 'approver', 'B')
  step('reverse', 'reversed', 'approver', 'B', false)
  const events = state.payrollExtra!.records[id].events
  assert.equal(events.length, 8)
  assert.equal(events[7].amount, -totalPay(first))
  state = produce(state, (draft) => {
    assert.ok(!prepareRun(draft, [input], false, 'payroll', 'A', en))
    assert.ok(
      prepareRun(draft, [{ ...input, adjustment: '0.250', reason: 'Correction' }], false, 'payroll', 'A', en),
    )
  })
  assert.equal(state.payrollExtra!.records[id].events.length, 9)
  assert.notEqual(state.payrollExtra!.records[id].run, events[0].run)
  step('approve', 'approved', 'approver', 'B')
})

test('payroll · failure never credits worker, requires correction and another approval', () => {
  const fresh = structuredClone(data)
  const w = fresh.jobs.find((j) => j.pay === 'dispatched')!
  assert.equal(recordStep(fresh, w.id, 'fail', 'payroll', 'A', '', en), false)
  assert.ok(recordStep(fresh, w.id, 'fail', 'payroll', 'A', 'Refused by bank', en))
  assert.equal(w.pay, 'failed')
  assert.equal(recordStep(fresh, w.id, 'reconcile', 'payroll', 'A', '', en), false)
  assert.equal(recordStep(fresh, w.id, 'acknowledge', 'payroll', 'A', '', en), false)
  assert.deepEqual(available(w, readRecord(fresh, w, en), 'admin', 'X'), [])
  assert.ok(
    prepareRun(fresh, [{ ...initialEntry(w), reason: 'Corrected reference' }], false, 'payroll', 'A', en),
  )
  assert.equal(w.pay, 'prepared')
})

test('payroll · a late change blocks approval until returned for a fresh review', () => {
  const fresh = structuredClone(data)
  assert.ok(prepareRun(fresh, [input], false, 'payroll', 'A', en))
  const worker = fresh.jobs.find((w) => w.id === first.id)!
  worker.hours += 1
  assert.equal(recordStep(fresh, first.id, 'approve', 'approver', 'B', '', en), false)
  assert.equal(worker.pay, 'prepared')
  assert.equal(recordStep(fresh, first.id, 'return', 'approver', 'B', 'Shift amendment', en), true)
  assert.equal(worker.pay, 'none')
  assert.equal(fresh.payrollExtra!.records[first.id].events[0].input?.hours, input.hours)
})

test('payroll · bank hold requires evidence and cannot jump to dispatch', () => {
  const fresh = structuredClone(data)
  const held = fresh.jobs.find((w) => w.shift === 'verified' && !w.bankReady)!
  assert.equal(recordStep(fresh, held.id, 'bank', 'approver', 'B', 'BV-28', en), false)
  assert.equal(recordStep(fresh, held.id, 'bank', 'payroll', 'A', '', en), false)
  assert.equal(recordStep(fresh, held.id, 'bank', 'payroll', 'A', 'BV-28', en), true)
  assert.equal(recordStep(fresh, held.id, 'dispatch', 'payroll', 'A', 'OUT-28', en), false)
  assert.ok(prepareRun(fresh, [initialEntry(held)], false, 'payroll', 'A', en))
})
