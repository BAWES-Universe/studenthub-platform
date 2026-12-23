import { useState } from 'react'
import {
  ArrowRight,
  Bookmark,
  CalendarDays,
  ChevronRight,
  Clock3,
  MapPin,
  Search,
  SlidersHorizontal,
  Wallet,
  X,
} from 'lucide-react'
import { useHub } from './hub'
import { Button, Empty, Field, Inspector, Logo, Modal, Page, Panel, Pill, Row, Tabs } from './ui'
import { currentWorker, type T, type Work } from './model'
import { ShiftPass } from './ShiftPass'
import { CandidateProfile, ApplicationDetail } from './CandidateProfile'
import { WorkerInviteDetail, WorkerInvites } from './CandidateInvite'
import { ShiftDetail, Earnings, payLabel, shiftLabel, payAmount } from './CandidateWork'
import './candidate.css'

import { extras, dateLabel, hasOffer, payAlert, priority, publicJob } from './candidateActions'
export type { WorkerExtra } from './candidateActions'

function stageLabel(j: Work, t: T) {
  return {
    none: t('Open', 'متاحة'),
    applied: t('Applied', 'تم التقديم'),
    shortlisted: t('Shortlisted', 'القائمة المختصرة'),
    contacted: t('In review', 'قيد المراجعة'),
    offered: t('Offer ready', 'عرض بانتظارك'),
    placed: t('Placed', 'تم تأكيد العمل'),
    rejected: t('Not selected', 'لم يتم الاختيار'),
    withdrawn: t('Withdrawn', 'تم سحب الطلب'),
  }[j.stage]
}
const owned = (j: Work) => j.mine && j.stage !== 'none'
const hasShift = (j: Work) => j.mine && j.stage === 'placed'
const hasPay = (j: Work) =>
  hasShift(j) && (j.pay !== 'none' || j.shift === 'verified' || j.shift === 'approved')

function Spotlight({ listing }: { listing: Work }) {
  const { t, money, open, go, ar } = useHub()
  const mode = !owned(listing)
    ? 'discover'
    : hasPay(listing)
      ? 'mypay'
      : hasShift(listing)
        ? 'shifts'
        : 'applications'
  const labels = {
    discover: t('In the spotlight', 'فرصة مميّزة'),
    applications: stageLabel(listing, t),
    shifts: shiftLabel(listing, t),
    mypay: payLabel(listing, t),
  }
  const action = {
    discover: t('View opening', 'عرض الفرصة'),
    applications:
      listing.stage === 'offered' ? t('Review offer', 'مراجعة العرض') : t('View application', 'عرض الطلب'),
    shifts: t('View shift', 'عرض الوردية'),
    mypay: t('View pay', 'تفاصيل الأجر'),
  }
  return (
    <section className="sh-hero">
      <ShiftPass />
      <div className="sh-lead">
        <div className="sh-overline">{labels[mode]}</div>
        <h2>
          <bdi>{t(listing.title, listing.titleAr)}</bdi>
        </h2>
        <div className="sh-terms">
          <span>
            <MapPin size={15} />
            <bdi>{t(listing.location, listing.locationAr)}</bdi>
          </span>
          <span>
            <CalendarDays size={15} />
            <bdi>{dateLabel(listing, ar)}</bdi>
          </span>
          <span data-mixed-price="">
            <Wallet size={15} />
            <bdi className="num">{money(listing.rate)}</bdi>
            {t('/ hr', ' للساعة')}
          </span>
        </div>
        <button
          className="sh-cta"
          onClick={() => (mode === 'discover' ? open(listing.id) : go(mode, listing.id))}
        >
          {action[mode]}
          <ArrowRight size={18} className="sh-direction" />
        </button>
      </div>
    </section>
  )
}

const defaultFilter = { slot: 'any', rate: '0', place: '', sort: 'new' }
function Discovery() {
  const { data, t, ar, money, detail, open, mutate, go } = useHub()
  const [query, setQuery] = useState('')
  const [savedOnly, setSavedOnly] = useState(false)
  const [filters, setFilters] = useState(defaultFilter)
  const [edit, setEdit] = useState<typeof filters>()
  const saved = data.workerExtra?.saved ?? []
  const published = data.jobs.filter(publicJob)
  const lead =
    data.jobs.find(
      (j) =>
        j.id === data.active && (owned(j) || publicJob(j)) && !['withdrawn', 'rejected'].includes(j.stage),
    ) ?? published[0]
  const next = priority(data)
  const attention = {
    shifts:
      next?.count === 1 ? t('Shift in progress', 'وردية جارية') : t('Shifts in progress', 'ورديات جارية'),
    applications:
      next?.count === 1 ? t('Offer to review', 'عرض بانتظارك') : t('Offers to review', 'عروض بانتظارك'),
    mypay:
      next?.count === 1 ? t('Payment update', 'تحديث على الدفعة') : t('Payment updates', 'مستجدات الدفعات'),
  }
  const match = (f: typeof filters) => {
    const search = query.trim().toLocaleLowerCase()
    const matches = published.filter(
      (j) =>
        (!savedOnly || saved.includes(j.id)) &&
        (!search ||
          [j.id, j.company, j.companyAr, j.title, j.titleAr, j.location, j.locationAr]
            .join(' ')
            .toLocaleLowerCase()
            .includes(search)) &&
        (!f.place || f.place === j.location) &&
        (f.slot === 'any' || (f.slot === 'am' ? j.start < '12:00' : j.start >= '12:00')) &&
        j.rate >= Number(f.rate),
    )
    if (f.sort === 'pay') matches.sort((a, b) => b.rate - a.rate)
    if (f.sort === 'soon') matches.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start))
    return matches
  }
  const openings = match(filters)
  const count =
    Number(filters.rate !== '0') +
    Number(filters.slot !== 'any') +
    Number(!!filters.place) +
    Number(filters.sort !== 'new')
  const reset = () => {
    setFilters(defaultFilter)
    setQuery('')
    setSavedOnly(false)
  }
  const bookmark = (j: Work) => {
    const already = saved.includes(j.id)
    mutate(
      already ? t('Removed from saved', 'أُزيلت من المحفوظات') : t('Opening saved', 'حُفظت الفرصة'),
      (d) => {
        const profile = extras(d)
        const ids = new Set(profile.saved)
        if (already) ids.delete(j.id)
        else ids.add(j.id)
        profile.saved = [...ids]
      },
    )
  }
  const locations = [...new Map(published.map((j) => [j.location, j.locationAr]))]
  const savedCount = published.filter((j) => saved.includes(j.id)).length
  return (
    <Page
      title={t('Discover', 'استكشف الفرص')}
      sub={t('Welcome back, ' + currentWorker[0].split(' ')[0] + '.', 'أهلاً بعودتك يا نور.')}
      actions={
        <Button variant="secondary" onClick={() => (next ? go(next.screen, next.id) : go('applications'))}>
          {next ? (
            <>
              <bdi className="sh-priority">{next.count}</bdi>
              {attention[next.screen]}
            </>
          ) : (
            t('My applications', 'طلباتي')
          )}
          <ChevronRight size={16} className="sh-direction" />
        </Button>
      }
    >
      <div className="sh-discovery stack">
        {lead && !query && !savedOnly && !count && <Spotlight listing={lead} />}
        <div className="sh-tools">
          <label className="sh-query">
            <Search size={18} />
            <input
              aria-label={t('Search openings', 'البحث عن فرصة')}
              type="search"
              placeholder={t('Role, company or area', 'المسمّى أو الشركة أو المنطقة')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <Button variant={count ? 'primary' : 'secondary'} onClick={() => setEdit(filters)}>
            <SlidersHorizontal size={16} />
            {t('Filters', 'تصفية')}
            {count > 0 && <bdi>{count}</bdi>}
          </Button>
          <Button
            aria-pressed={savedOnly}
            variant={savedOnly ? 'primary' : 'secondary'}
            onClick={() => setSavedOnly(!savedOnly)}
          >
            <Bookmark size={16} fill={savedOnly ? 'currentColor' : 'none'} />
            {t('Saved', 'المحفوظة')}
            <bdi>{savedCount}</bdi>
          </Button>
        </div>
        <div className="sh-count">
          <h2 aria-live="polite">
            {savedOnly ? t('Saved openings', 'الفرص المحفوظة') : t('Open positions', 'الفرص المتاحة')}
            <bdi>{openings.length}</bdi>
          </h2>
          {(query || !!count || savedOnly) && (
            <Button variant="quiet" size="sm" onClick={reset}>
              <X size={14} />
              {t('Clear all', 'مسح الكل')}
            </Button>
          )}
        </div>
        {!openings.length ? (
          <Empty
            title={
              savedOnly && !savedCount
                ? t('No saved openings yet', 'لا توجد فرص محفوظة بعد')
                : t('No matching openings', 'لا نتائج مطابقة')
            }
            text={
              savedOnly && !savedCount
                ? t(
                    'Tap the bookmark on an opening to keep it here.',
                    'استخدم علامة الحفظ على بطاقة الفرصة للرجوع إليها هنا.',
                  )
                : t('Try a different area or time.', 'جرّب منطقة أو وقتًا آخر.')
            }
            action={
              <Button variant="secondary" onClick={reset}>
                {t('See all openings', 'عرض كل الفرص')}
              </Button>
            }
          />
        ) : (
          <div className="sh-offers">
            {openings.map((j) => {
              const isSaved = saved.includes(j.id)
              const title = t(j.title, j.titleAr)
              return (
                <article key={j.id} className={'sh-offer' + (detail === j.id ? ' is-open' : '')}>
                  <div className="sh-company">
                    <Logo n={j.org} />
                    <span>
                      <bdi>{t(j.company, j.companyAr)}</bdi>
                    </span>
                    <Button
                      variant="quiet"
                      size="icon"
                      aria-pressed={isSaved}
                      aria-label={t('Save ' + title, 'حفظ ' + title)}
                      onClick={() => bookmark(j)}
                    >
                      <Bookmark size={18} fill={isSaved ? 'currentColor' : 'none'} />
                    </Button>
                  </div>
                  <button
                    className="sh-link"
                    aria-current={detail === j.id ? true : undefined}
                    data-row={j.id}
                    onClick={() => open(j.id)}
                  >
                    <bdi>{title}</bdi>
                  </button>
                  <div className="sh-facts">
                    <div>
                      <MapPin size={15} />
                      <bdi>{t(j.location, j.locationAr)}</bdi>
                    </div>
                    <div>
                      <Clock3 size={15} />
                      <bdi>{dateLabel(j, ar)}</bdi>
                      <bdi dir="ltr">
                        {j.start} – {j.end}
                      </bdi>
                    </div>
                  </div>
                  <div className="sh-bottom">
                    <span>
                      <strong>
                        <bdi>{money(j.rate)}</bdi>
                      </strong>{' '}
                      <span className="small">{t('/ hr', 'للساعة')}</span>
                    </span>
                    <span className="sh-next">
                      <ArrowRight size={17} className="sh-direction" />
                    </span>
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </div>
      {edit && (
        <Modal
          title={t('Narrow your search', 'تصفية الفرص')}
          onClose={() => setEdit(undefined)}
          actions={
            <>
              <Button variant="quiet" onClick={() => setEdit(defaultFilter)}>
                {t('Reset', 'إعادة الضبط')}
              </Button>
              <Button
                onClick={() => {
                  setFilters(edit)
                  setEdit(undefined)
                }}
              >
                {t('Show results', 'عرض النتائج')} <bdi>{match(edit).length}</bdi>
              </Button>
            </>
          }
        >
          <div className="stack">
            <Field label={t('Area', 'المنطقة')}>
              <select value={edit.place} onChange={(e) => setEdit({ ...edit, place: e.target.value })}>
                <option value="">{t('All areas', 'كل المناطق')}</option>
                {locations.map(([en, arabic]) => (
                  <option key={en} value={en}>
                    {t(en, arabic)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t('Shift starts', 'بداية الوردية')}>
              <select value={edit.slot} onChange={(e) => setEdit({ ...edit, slot: e.target.value })}>
                <option value="any">{t('Any time', 'أي وقت')}</option>
                <option value="am">{t('Before noon', 'قبل الظهر')}</option>
                <option value="pm">{t('Noon or later', 'من الظهر فصاعدًا')}</option>
              </select>
            </Field>
            <Field label={t('Minimum hourly rate', 'الحد الأدنى للأجر بالساعة')}>
              <select value={edit.rate} onChange={(e) => setEdit({ ...edit, rate: e.target.value })}>
                <option value="0">{t('Any rate', 'أي أجر')}</option>
                {[2000, 2500, 3000, 3500, 4000, 5000].map((rate) => (
                  <option key={rate} value={rate}>
                    {money(rate)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t('Order by', 'الترتيب حسب')}>
              <select value={edit.sort} onChange={(e) => setEdit({ ...edit, sort: e.target.value })}>
                <option value="new">{t('Recently added', 'الأحدث')}</option>
                <option value="soon">{t('Earliest shift', 'أقرب وردية')}</option>
                <option value="pay">{t('Highest hourly rate', 'الأعلى أجرًا')}</option>
              </select>
            </Field>
          </div>
        </Modal>
      )}
    </Page>
  )
}

function Worklist() {
  const { data, screen, t, open, go, ar, money } = useHub()
  const [mode, setMode] = useState('all')
  const pay = screen === 'mypay'
  const shifts = screen === 'shifts'
  const jobs = data.jobs.filter(pay ? hasPay : shifts ? hasShift : owned)
  const urgent = (j: Work) =>
    pay ? payAlert(j) : shifts ? ['working', 'scheduled', 'absent'].includes(j.shift) : hasOffer(j)
  const active = jobs.find((j) => j.id === data.active)
  const rows = jobs
    .filter((j) => mode === 'all' || urgent(j))
    .sort(
      (a, b) =>
        Number(b.id === active?.id) - Number(a.id === active?.id) ||
        Number(urgent(b)) - Number(urgent(a)) ||
        (shifts ? a.date.localeCompare(b.date) : b.date.localeCompare(a.date)),
    )
  return (
    <Page
      title={
        pay ? t('Earnings', 'أجوري') : shifts ? t('My shifts', 'وردياتي') : t('My applications', 'طلباتي')
      }
      sub={
        pay
          ? t('Trace each amount to its hours and rate.', 'راجعي الساعات والأجر بالساعة لكل مبلغ.')
          : shifts
            ? t('All shifts use Kuwait time.', 'جميع المواعيد بتوقيت الكويت.')
            : t('Track your applications and respond to offers.', 'تابعي طلباتك وردّي على عروض العمل.')
      }
    >
      {pay && <Earnings jobs={jobs} />}
      {!pay && !shifts && <WorkerInvites />}
      <Panel>
        <Tabs
          value={mode}
          onChange={setMode}
          items={[
            { id: 'all', label: t('All', 'الكل'), count: jobs.length },
            {
              id: 'attention',
              label: pay
                ? t('Needs review', 'تحتاج إلى مراجعة')
                : shifts
                  ? t('To do', 'للمتابعة')
                  : t('Offers', 'العروض'),
              count: jobs.filter(urgent).length,
            },
          ]}
        />
        {!rows.length ? (
          <Empty
            title={
              mode !== 'all'
                ? t('All caught up', 'أكملتِ كل المهام')
                : pay
                  ? t('No approved hours yet', 'لا توجد ساعات معتمدة بعد')
                  : shifts
                    ? t('No shifts yet', 'لا توجد ورديات بعد')
                    : t('No applications yet', 'لم تقدّمي على أي فرصة بعد')
            }
            text={
              mode !== 'all'
                ? undefined
                : pay
                  ? t('Approved shifts will appear here.', 'ستظهر هنا الورديات بعد اعتمادها.')
                  : shifts
                    ? t(
                        'Accept an offer to add it to your schedule.',
                        'بمجرد قبول العرض ستظهر الوردية في جدولك.',
                      )
                    : t('Find a shift that fits your week.', 'اختاري وردية تناسب جدولك هذا الأسبوع.')
            }
            action={
              mode !== 'all' ? (
                <Button variant="secondary" onClick={() => setMode('all')}>
                  {t('Show all', 'عرض الكل')}
                </Button>
              ) : (
                <Button onClick={() => go(pay ? 'shifts' : shifts ? 'applications' : 'discover')}>
                  {pay
                    ? t('View shifts', 'عرض الورديات')
                    : shifts
                      ? t('View offers', 'عرض العروض')
                      : t('Find openings', 'البحث عن فرص')}
                </Button>
              )
            }
          />
        ) : (
          <div className="list">
            {rows.map((j) => (
              <Row
                key={j.id}
                id={j.id}
                start={<Logo n={j.org} />}
                title={<bdi>{t(j.title, j.titleAr)}</bdi>}
                sub={
                  <>
                    <bdi>{t(j.company, j.companyAr)}</bdi> · <bdi>{dateLabel(j, ar)}</bdi>
                    {shifts && (
                      <>
                        {' '}
                        ·{' '}
                        <bdi dir="ltr">
                          {j.start} – {j.end}
                        </bdi>
                      </>
                    )}
                  </>
                }
                end={
                  <span className="line">
                    {pay && <bdi className="num strong">{money(payAmount(j))}</bdi>}
                    <Pill
                      tone={
                        urgent(j)
                          ? 'warn'
                          : pay
                            ? ['paid', 'reconciled'].includes(j.pay)
                              ? 'good'
                              : 'neutral'
                            : hasShift(j)
                              ? 'good'
                              : 'blue'
                      }
                    >
                      {pay ? payLabel(j, t) : shifts ? shiftLabel(j, t) : stageLabel(j, t)}
                    </Pill>
                  </span>
                }
                onClick={() => open(j.id)}
              />
            ))}
          </div>
        )}
      </Panel>
    </Page>
  )
}

export default function Candidate() {
  const { data, detail, screen, t, close } = useHub()
  const item = detail
    ? data.jobs.find(
        (j) =>
          j.id === detail &&
          (screen === 'discover'
            ? publicJob(j) || owned(j)
            : screen === 'applications'
              ? owned(j)
              : screen === 'mypay'
                ? hasPay(j)
                : hasShift(j)),
      )
    : undefined
  if (screen === 'profile') return <CandidateProfile />
  const inviteOpen =
    screen === 'applications' &&
    !!detail &&
    (data.loop.invitations.some((i) => i.id === detail) || data.loop.contracts.some((c) => c.id === detail))
  return (
    <>
      {screen === 'discover' ? <Discovery /> : <Worklist key={screen} />}
      {inviteOpen && <WorkerInviteDetail key={detail} id={detail} />}
      {detail &&
        !inviteOpen &&
        (item ? (
          screen === 'shifts' || screen === 'mypay' ? (
            <ShiftDetail key={screen + detail} job={item} />
          ) : (
            <ApplicationDetail key={detail} job={item} />
          )
        ) : (
          <Inspector title={t('Unavailable', 'غير متاح')}>
            <Empty
              title={t('This item is unavailable', 'هذا السجل غير متاح')}
              action={<Button onClick={close}>{t('Go back', 'الرجوع')}</Button>}
            />
          </Inspector>
        ))}
    </>
  )
}
