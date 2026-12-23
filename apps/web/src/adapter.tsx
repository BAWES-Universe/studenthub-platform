import { projectStaff } from './staffRecords'
import { produce } from 'immer'
import { currentWorker, fixtures, type Data, type Role, type Work } from './model'
import { billingProjection } from './billingLedger'
import { publicJob } from './candidateActions'
import { acceptingInvite, projectLoop } from './loop'

export function visible(d: Data, r: Role, j: Work) {
  switch (r) {
    case 'admin':
      return false
    case 'worker':
      return publicJob(j) || j.mine
    case 'owner':
    case 'delegate':
      return (
        j.org === d.org &&
        j.branch === d.branch &&
        (r === 'owner' || (d.delegateEnabled && d.org === 0 && d.branch === 0))
      )
    case 'recruiter': {
      if (j.status === 'draft') return false
      const note = d.staffExtra?.[j.id]
      const covered = !!note?.away && note.coveredBy === 'yousef'
      if (d.recruiterSeat === 'yousef') return covered
      return j.assigned && !note?.away
    }
    case 'ops':
    case 'support':
      return j.status !== 'draft'
    default:
      return j.stage === 'placed' && j.shift === 'verified'
  }
}
export const scoped = (d: Data, r: Role) =>
  ['owner', 'delegate'].includes(r) ? r + '-' + d.org + '-' + d.branch : r
function projectJob(j: Work, r: Role) {
  const row = { ...j }
  if (r !== 'worker') row.mine = false
  if (r === 'worker') row.issue = ''
  if (!['worker', 'payroll', 'approver', 'billing'].includes(r)) {
    row.pay = 'none'
    row.late = false
  }
  if (!['worker', 'payroll', 'approver'].includes(r)) row.adjustment = 0
  if (!['payroll', 'approver'].includes(r)) row.bankReady = false
  if (!['payroll', 'approver', 'worker', 'recruiter'].includes(r)) row.rate = 0
  if (!['worker', 'support', 'ops'].includes(r)) {
    row.issue = ''
    row.support = 'none'
  }
  if (
    !['owner', 'billing'].includes(r) ||
    (r === 'owner' && ['draft', 'reviewed', 'none'].includes(j.invoice))
  ) {
    row.invoice = 'none'
    row.billRate = 0
    row.credit = row.received = 0
    row.dispute = ''
    row.overdue = false
  }
  return row
}
export function projection(d: Data, r: Role): Data {
  const jobs = d.jobs.filter((j) => visible(d, r, j)).map((j) => projectJob(j, r))
  const allowed = new Set(jobs.map((j) => j.id))
  const filter = <V,>(values: Record<string, V>) =>
    Object.fromEntries(Object.entries(values).filter(([id]) => allowed.has(id)))
  const staff = ['support', 'ops', 'recruiter'].includes(r)
  const employer = r === 'owner' || r === 'delegate'
  const source = d.employerExtra
  return {
    jobs,
    serial: d.serial,
    active: allowed.has(d.active) ? d.active : jobs[0]?.id || '',
    org: employer ? d.org : 0,
    branch: employer ? d.branch : 0,
    document: r === 'worker' || r === 'recruiter' ? d.document : 'offline',
    delegateEnabled: r === 'admin' || r === 'delegate' ? d.delegateEnabled : false,
    proposals: d.proposals.filter((x) => x.scope === scoped(d, r)),
    revoked: d.revoked.filter((x) => x === r),
    audit: d.audit
      .filter((a) => a.role === r && (!a.job || allowed.has(a.job)))
      .filter((a) => !employer || a.scope === scoped(d, r)),
    workerExtra:
      r === 'worker'
        ? d.workerExtra
        : r === 'recruiter'
          ? { evidence: filter(d.workerExtra?.evidence || {}) }
          : undefined,
    adminExtra: r === 'admin' ? d.adminExtra : undefined,
    staffExtra: staff
      ? Object.fromEntries(
          Object.entries(filter(d.staffExtra || {})).map(([id, item]) => [id, projectStaff(item, r)]),
        )
      : undefined,
    employerExtra:
      source && employer
        ? {
            advertised: filter(source.advertised),
            signed: filter(source.signed),
            prepared: filter(source.prepared),
          }
        : undefined,
    payrollExtra: r === 'payroll' || r === 'approver' ? d.payrollExtra : undefined,
    billingExtra: billingProjection(d, r),
    loop: projectLoop(d, r, jobs),
    recruiterSeat: d.recruiterSeat,
  }
}
// Fixture-only guard rails. A browser cannot enforce real grant or resource access.
const extraKeys: Record<Role, string[]> = {
  worker: ['workerExtra', 'document', 'loop'],
  owner: ['employerExtra', 'billingExtra'],
  delegate: ['employerExtra'],
  recruiter: ['staffExtra', 'loop'],
  ops: ['staffExtra'],
  support: ['staffExtra'],
  admin: ['adminExtra', 'delegateEnabled'],
  payroll: ['payrollExtra'],
  approver: ['payrollExtra'],
  billing: ['billingExtra'],
}
const workKeys: Record<Role, string[]> = {
  worker: [
    'mine',
    'stage',
    'shift',
    'worker',
    'workerAr',
    'hours',
    'requestedHours',
    'reason',
    'support',
    'issue',
    'status',
  ],
  owner: ['stage', 'status', 'shift', 'reason', 'requestedHours', 'dispute', 'invoice'],
  delegate: [],
  recruiter: ['stage', 'status'],
  ops: ['assigned', 'hours', 'shift', 'requestedHours', 'reason', 'support', 'issue'],
  support: ['support', 'issue'],
  admin: [],
  payroll: ['pay', 'adjustment', 'bankReady'],
  approver: ['pay'],
  billing: ['invoice', 'received', 'credit', 'dispute', 'overdue'],
}
function checkRow(data: Data, prev: Work, j: Work, r: Role) {
  const editable = prev.status === 'draft' && ['owner', 'delegate'].includes(r)
  if (editable)
    return (
      (r === 'owner' || j.status === 'draft') &&
      prev.org === j.org &&
      prev.branch === j.branch &&
      prev.pay === j.pay &&
      prev.invoice === j.invoice &&
      prev.stage === j.stage
    )
  if (Object.keys(prev).some((k) => prev[k as keyof Work] !== j[k as keyof Work] && !workKeys[r].includes(k)))
    return false
  if (r === 'worker' && !prev.mine) {
    const invited =
      j.mine && j.stage === 'placed' && j.worker === currentWorker[0] && acceptingInvite(data, prev)
    const applying = j.mine && j.stage === 'applied' && publicJob(prev)
    if (!invited && !applying) return false
  }
  if (r === 'owner' && j.invoice !== prev.invoice && j.invoice !== 'disputed') return false
  if ((r === 'payroll' || r === 'approver') && j.pay !== prev.pay) {
    const link = prev.pay + '>' + j.pay
    const allowed =
      r === 'approver'
        ? ['prepared>approved', 'prepared>none', 'paid>reversed', 'reconciled>reversed']
        : [
            'none>prepared',
            'failed>prepared',
            'reversed>prepared',
            'approved>ready',
            'ready>dispatched',
            'dispatched>paid',
            'dispatched>failed',
            'paid>reconciled',
          ]
    if (!allowed.includes(link)) return false
  }
  return true
}
export function commit(d: Data, r: Role, actor: string, message: string, recipe: (draft: Data) => void) {
  if (r === 'delegate' && (!d.delegateEnabled || d.org !== 0 || d.branch !== 0)) return d
  const next = produce(d, (draft) => {
    recipe(draft as Data)
  })
  if (next === d) return d
  const keys = ['jobs', 'serial', 'active', 'proposals', 'revoked', ...extraKeys[r]]
  if (Object.keys(next).some((k) => d[k as keyof Data] !== next[k as keyof Data] && !keys.includes(k)))
    return d
  const byId = new Map(d.jobs.map((j) => [j.id, j]))
  let job: string | undefined
  for (const j of next.jobs) {
    const prev = byId.get(j.id)
    if (prev === j) continue
    if (prev && j.pay === 'reversed' && prev.pay !== j.pay && !d.payrollExtra?.records[j.id]?.reversal)
      return d
    if (prev) {
      if (!visible(d, r, prev) || !checkRow(d, prev, j, r)) return d
    } else if (
      !['owner', 'delegate', 'ops'].includes(r) ||
      !visible(d, r, j) ||
      (r === 'delegate' && j.status !== 'draft') ||
      j.stage !== 'none' ||
      j.pay !== 'none' ||
      j.invoice !== 'none'
    )
      return d
    job ??= j.id
  }
  if (next.jobs.length < d.jobs.length || new Set(next.jobs.map((j) => j.id)).size !== next.jobs.length)
    return d
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kuwait',
    hour: '2-digit',
    minute: '2-digit',
  })
  return produce(next, (draft) => {
    draft.audit.unshift({
      id: 'E-' + (700 + d.audit.length),
      time: clock.format(new Date()),
      message,
      actor,
      role: r,
      job,
      scope: scoped(d, r),
    })
  })
}
export class FixtureAdapter {
  private records = fixtures()
  read(role: Role) {
    return projection(this.records, role)
  }
  write(role: Role, actor: string, message: string, recipe: (draft: Data) => void) {
    const updated = commit(this.records, role, actor, message, recipe)
    if (updated === this.records) return false
    this.records = updated
    return true
  }
  switchBranch(org: number, branch: number) {
    if (![0, 1].includes(org) || ![0, 1].includes(branch)) return
    this.records = { ...this.records, org, branch }
  }
  setSeat(seat: Data['recruiterSeat']) {
    if (this.records.recruiterSeat === seat) return
    this.records = { ...this.records, recruiterSeat: seat }
  }
  scenario(change: (d: Data) => void) {
    this.records = produce(this.records, (d) => {
      change(d as Data)
    })
  }
  reset() {
    this.records = fixtures()
  }
}
