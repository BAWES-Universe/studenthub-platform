import { currentWorker, type Data, type Work } from './model'

export interface WorkerExtra {
  saved?: string[]
  reports?: Record<string, string>
  bio?: string
  availability?: 'any' | 'am' | 'pm'
  evidence?: Record<string, boolean>
}
export function extras(d: Data): WorkerExtra {
  return (d.workerExtra ??= {})
}

const calendars = ['en-GB', 'ar-KW-u-nu-latn'].map(
  (locale) =>
    new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      timeZone: 'Asia/Kuwait',
    }),
)
export function dateLabel(j: Work, ar: boolean) {
  return calendars[ar ? 1 : 0].format(new Date(j.date + 'T12:00:00+03:00'))
}
export function period(j: Work) {
  const minutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5))
  const span = minutes(j.end) - minutes(j.start)
  return (span < 0 ? span + 1440 : span) / 60
}
export function workedHours(value: string) {
  const input = value
    .trim()
    .replace(/[٠-٩]/g, (i) => String(i.charCodeAt(0) - 1632))
    .replace(/[٫,]/g, '.')
  if (!/^\d{1,2}(?:\.\d{1,2})?$/.test(input)) return NaN
  const n = Number(input)
  return n > 0 && n <= 24 && Number.isInteger(n * 4) ? n : NaN
}
export const publicJob = (j: Work) => j.stage === 'none' && (j.status === 'open' || j.status === 'filling')
export const hasOffer = (j: Work) => j.mine && j.stage === 'offered' && j.status !== 'closed'
export const payAlert = (j: Work) =>
  j.mine &&
  j.stage === 'placed' &&
  (j.pay === 'failed' || j.pay === 'reversed' || (j.late && j.pay !== 'paid' && j.pay !== 'reconciled'))

export function priority(d: Data) {
  const queue = [
    { screen: 'shifts', jobs: d.jobs.filter((j) => j.mine && j.stage === 'placed' && j.shift === 'working') },
    { screen: 'applications', jobs: d.jobs.filter(hasOffer) },
    { screen: 'mypay', jobs: d.jobs.filter(payAlert) },
  ] as const
  const next = queue.find((group) => group.jobs.length)
  if (!next) return
  const target = next.jobs.find((j) => j.id === d.active) ?? next.jobs[0]
  return { screen: next.screen, id: target.id, count: next.jobs.length }
}

// An application in this fixture is keyed by the signed-in worker and the request.
// A second call preserves the existing stage, evidence choice and identity.
export function applyOnce(
  d: Data,
  id: string,
  includeDocument: boolean,
): 'applied' | 'duplicate' | 'missing' | 'unavailable' {
  const job = d.jobs.find((j) => j.id === id)
  if (!job) return 'unavailable'
  if (job.mine && job.stage !== 'none') return 'duplicate'
  if (!publicJob(job)) return 'unavailable'
  if (includeDocument && d.document !== 'ready') return 'missing'
  job.mine = true
  job.worker = currentWorker[0]
  job.workerAr = currentWorker[1]
  job.stage = 'applied'
  d.active = id
  const profile = extras(d)
  const records = (profile.evidence ??= {})
  records[id] = includeDocument
  return 'applied'
}
