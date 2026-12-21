import { useState } from 'react'
import { ArrowRight, CalendarDays, Check, Clock3, FileCheck2, MapPin, Pencil, UserRound } from 'lucide-react'
import { useHub } from './hub'
import { Avatar, Button, Field, Inspector, KV, Logo, Modal, Notice, Page, Panel, Pill } from './ui'
import { currentWorker, type T, type Work } from './model'
import {
  applyOnce,
  dateLabel,
  extras,
  hasOffer,
  period,
  publicJob,
  type WorkerExtra,
} from './candidateActions'

function summary(t: T) {
  return t(
    'I study business and enjoy working with people. I speak Arabic and English.',
    'أدرس إدارة الأعمال وأستمتع بالتعامل مع الناس. أتحدث العربية والإنجليزية.',
  )
}

function Documents() {
  const { data, t } = useHub()
  if (data.document === 'offline')
    return (
      <Notice tone="warn" title={t('Document service unavailable', 'خدمة المستندات غير متاحة')}>
        {t(
          'Documents are not connected to this workspace. You can still apply with your profile.',
          'خدمة المستندات غير مفعّلة في مساحة العمل هذه. يمكنكِ التقديم بملفك الشخصي.',
        )}
      </Notice>
    )
  if (data.document === 'missing')
    return (
      <Notice title={t('No enrollment letter on file', 'إثبات القيد غير مرفق')} tone="warn">
        {t(
          'You can apply without it. If the recruiter asks, get a current letter from your university.',
          'يمكنكِ التقديم من دونه. إذا طلبه مسؤول التوظيف، استخرجي إثبات قيد حديثًا من الجامعة.',
        )}
      </Notice>
    )
  return (
    <div className="between">
      <span className="line">
        <FileCheck2 size={18} />
        {t('Enrollment letter', 'إثبات قيد جامعي')}
      </span>
      <Pill tone="good">{t('On file', 'متوفر')}</Pill>
    </div>
  )
}

export function CandidateProfile() {
  const { data, t, mutate, go } = useHub()
  const [editing, setEditing] = useState(false)
  const [bio, setBio] = useState(data.workerExtra?.bio ?? summary(t))
  const [availability, setAvailability] = useState<NonNullable<WorkerExtra['availability']>>(
    data.workerExtra?.availability ?? 'any',
  )
  const options = {
    any: t('Flexible', 'مرنة'),
    am: t('Mornings', 'صباحية'),
    pm: t('Afternoons and evenings', 'بعد الظهر والمساء'),
  }
  const profile = data.workerExtra
  function save() {
    if (!bio.trim()) return
    if (
      mutate(t('Profile updated', 'حُفظ الملف الشخصي'), (d) => {
        const own = extras(d)
        own.availability = availability
        own.bio = bio.trim()
      })
    )
      setEditing(false)
  }
  return (
    <Page
      title={t('My profile', 'ملفي الشخصي')}
      actions={
        <Button variant="secondary" onClick={() => go('discover')}>
          {t('Discover openings', 'استكشاف الفرص')}
          <ArrowRight size={16} className="sh-direction" />
        </Button>
      }
    >
      <div className="grid2">
        <Panel
          title={t('About me', 'نبذة عنّي')}
          action={
            <Button
              size="sm"
              variant="quiet"
              onClick={() => {
                setBio(profile?.bio ?? summary(t))
                setAvailability(profile?.availability ?? 'any')
                setEditing(true)
              }}
            >
              <Pencil size={15} />
              {t('Edit', 'تعديل')}
            </Button>
          }
        >
          <div className="stack">
            <div className="line">
              <Avatar name={t(...currentWorker)} />
              <strong>{t(...currentWorker)}</strong>
            </div>
            <p className="sh-note" dir="auto">
              {profile?.bio ?? summary(t)}
            </p>
            <KV
              label={t('Preferred shifts', 'الورديات المفضّلة')}
              value={options[profile?.availability ?? 'any']}
            />
          </div>
        </Panel>
        <Panel title={t('My documents', 'مستنداتي')}>
          <div className="stack">
            <Documents />
            <p className="small muted">
              {t(
                'Choose whether to include proof of enrollment each time you apply. Your banking information stays private.',
                'عند كل تقديم، اختاري ما إذا كنتِ تريدين إرفاق إثبات القيد. تبقى معلوماتك المصرفية خاصة.',
              )}
            </p>
          </div>
        </Panel>
      </div>
      {editing && (
        <Modal
          title={t('Edit profile', 'تعديل الملف الشخصي')}
          onClose={() => setEditing(false)}
          actions={
            <>
              <Button variant="secondary" onClick={() => setEditing(false)}>
                {t('Cancel', 'إلغاء')}
              </Button>
              <Button disabled={!bio.trim()} onClick={save}>
                {t('Save changes', 'حفظ التعديلات')}
              </Button>
            </>
          }
        >
          <div className="stack">
            <Field label={t('About me', 'نبذة عنّي')}>
              <textarea
                dir="auto"
                rows={4}
                value={bio}
                maxLength={320}
                onChange={(e) => setBio(e.target.value)}
              />
            </Field>
            <Field label={t('Preferred shifts', 'الورديات المفضّلة')}>
              <select
                value={availability}
                onChange={(e) => setAvailability(e.target.value as typeof availability)}
              >
                {Object.entries(options).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </Field>
          </div>
        </Modal>
      )}
    </Page>
  )
}

function Progress({ job: j }: { job: Work }) {
  const { t, data } = useHub()
  if (j.stage === 'withdrawn' || j.stage === 'rejected')
    return (
      <Notice
        tone="info"
        title={
          j.stage === 'withdrawn'
            ? t('Application withdrawn', 'تم سحب الطلب')
            : t('Not selected', 'لم يتم الاختيار')
        }
      >
        {t(
          'This application is closed. You can explore other openings.',
          'أُغلق هذا الطلب. يمكنكِ الآن استكشاف فرص أخرى.',
        )}
      </Notice>
    )
  const labels = [
    t('Applied', 'التقديم'),
    t('Review', 'المراجعة'),
    t('Offer', 'العرض'),
    t('Placed', 'التعيين'),
  ]
  const step = j.stage === 'placed' ? 3 : j.stage === 'offered' ? 2 : j.stage === 'applied' ? 0 : 1
  const next = [
    t(
      'Your application is on file. You only need to apply once. Check My applications for updates.',
      'تم تسجيل طلبكِ ولا داعي لإعادة التقديم. تابعي المستجدات في «طلباتي».',
    ),
    t(
      'The hiring team is reviewing your details. An offer will appear here if selected.',
      'يراجع فريق التوظيف طلبكِ. سيظهر العرض هنا في حال اختيارك.',
    ),
    t(
      'Check the date, location and pay. Accepting adds this shift to your schedule.',
      'راجعي الموعد والموقع والأجر. عند القبول، ستُضاف الوردية إلى جدولك.',
    ),
    t(
      'Your place is confirmed. Open the shift to record your hours.',
      'تأكّد تعيينكِ. افتحي الوردية لتسجيل ساعات عملكِ.',
    ),
  ]
  const proof = data.workerExtra?.evidence?.[j.id]
  return (
    <div className="tight">
      <ol aria-label={t('Application progress', 'مراحل الطلب')} className="sh-steps">
        {labels.map((label, i) => (
          <li
            key={label}
            className={i < step ? 'is-done' : ''}
            aria-current={i === step ? 'step' : undefined}
          >
            <span>{i < step ? <Check size={15} /> : i + 1}</span>
            {label}
          </li>
        ))}
      </ol>
      <Notice
        tone={step === 1 ? 'info' : 'good'}
        title={
          step === 0
            ? t('Application received', 'استلمنا طلبكِ')
            : step === 2
              ? t('Offer ready', 'عرض عمل بانتظاركِ')
              : labels[step]
        }
      >
        {next[step]}
      </Notice>
      {proof !== undefined && (
        <div className="small muted">
          {proof
            ? t('Profile and enrollment letter included', 'أُرفق الملف الشخصي وإثبات القيد')
            : t('Profile only', 'الملف الشخصي فقط')}
        </div>
      )}
    </div>
  )
}

export function JobTerms({ job: j }: { job: Work }) {
  const { t, ar, money } = useHub()
  return (
    <div className="tight">
      <div className="line">
        <Logo n={j.org} />
        <strong>
          <bdi>{t(j.company, j.companyAr)}</bdi>
        </strong>
      </div>
      <div className="sh-facts">
        <div>
          <MapPin size={17} />
          <bdi>{t(j.location, j.locationAr)}</bdi>
        </div>
        <div>
          <CalendarDays size={17} />
          <bdi>{dateLabel(j, ar)}</bdi>
        </div>
        <div>
          <Clock3 size={17} />
          <bdi dir="ltr">
            {j.start} – {j.end}
          </bdi>
          {t('Kuwait time', 'بتوقيت الكويت')}
        </div>
      </div>
      <KV
        label={t('Hourly rate', 'الأجر بالساعة')}
        value={
          <strong>
            <bdi>{money(j.rate)}</bdi>
          </strong>
        }
      />
      <KV
        label={t('Estimated shift pay', 'الأجر التقديري للوردية')}
        value={
          <strong>
            <bdi>{money(Math.round(j.rate * period(j)))}</bdi>
          </strong>
        }
      />
    </div>
  )
}

type Decision = 'apply' | 'withdraw' | 'accept'
export function ApplicationDetail({ job: j }: { job: Work }) {
  const { data, mutate, go, t, notify } = useHub()
  const [action, setAction] = useState<Decision>()
  const [include, setInclude] = useState(false)
  const open = publicJob(j)
  const withdraw = j.mine && ['applied', 'shortlisted', 'contacted', 'offered'].includes(j.stage)
  const offer = hasOffer(j)
  const placed = j.mine && j.stage === 'placed'
  const title = t(j.title, j.titleAr)
  const prompts = {
    apply: t('Review application', 'مراجعة طلب التوظيف'),
    withdraw: t('Withdraw application?', 'تسحبين طلبكِ؟'),
    accept: t('Accept this offer?', 'قبول عرض العمل؟'),
  }
  const confirms = {
    apply: t('Confirm application', 'تأكيد التقديم'),
    withdraw: t('Confirm withdrawal', 'تأكيد السحب'),
    accept: t('Confirm placement', 'تأكيد التعيين'),
  }
  const results = {
    apply: t('Application received', 'استلمنا طلبكِ'),
    withdraw: t('Application withdrawn', 'تم سحب الطلب'),
    accept: t('Placement confirmed', 'تم تأكيد التعيين'),
  }
  function confirm() {
    if (!action) return
    if (action === 'apply' && !open) {
      notify(t('Already applied', 'سبق لكِ التقديم'))
      return
    }
    if ((action === 'withdraw' && !withdraw) || (action === 'accept' && !offer)) return
    if (
      mutate(results[action] + ' · ' + j.id, (d) => {
        if (action === 'apply') {
          applyOnce(d, j.id, include)
          return
        }
        const item = d.jobs.find((w) => w.id === j.id && w.mine)
        if (!item || item.stage !== j.stage) return
        if (action === 'withdraw') item.stage = 'withdrawn'
        if (action === 'accept' && item.stage === 'offered' && item.status !== 'closed') {
          item.stage = 'placed'
          item.shift = 'scheduled'
        }
        d.active = item.id
      })
    )
      setAction(undefined)
  }
  return (
    <Inspector
      title={title}
      sub={j.id}
      actions={
        <>
          {withdraw && (
            <Button variant="quiet" onClick={() => setAction('withdraw')}>
              {t('Withdraw', 'سحب الطلب')}
            </Button>
          )}
          {open ? (
            <Button onClick={() => setAction('apply')}>
              {t('Apply', 'تقديم الطلب')}
              <ArrowRight size={16} className="sh-direction" />
            </Button>
          ) : offer ? (
            <Button onClick={() => setAction('accept')}>{t('Accept offer', 'قبول العرض')}</Button>
          ) : placed ? (
            <Button onClick={() => go('shifts', j.id)}>{t('Go to shift', 'عرض الوردية')}</Button>
          ) : !withdraw ? (
            <Button variant="secondary" onClick={() => go('discover')}>
              {t('Find openings', 'البحث عن فرص')}
            </Button>
          ) : null}
        </>
      }
    >
      <div className="stack">
        {j.mine && <Progress job={j} />}
        <JobTerms job={j} />
        <div className="tight">
          <strong>{t('What you’ll do', 'مهام العمل')}</strong>
          <p className="sh-note muted" dir="auto">
            {t(j.description, j.descriptionAr)}
          </p>
        </div>
        {open && <Documents />}
      </div>
      {action && (
        <Modal
          title={prompts[action]}
          onClose={() => setAction(undefined)}
          actions={
            <>
              <Button variant="secondary" onClick={() => setAction(undefined)}>
                {t('Cancel', 'إلغاء')}
              </Button>
              <Button
                variant={action === 'withdraw' ? 'danger' : 'primary'}
                onClick={confirm}
                disabled={action === 'apply' && include && data.document !== 'ready'}
              >
                {confirms[action]}
              </Button>
            </>
          }
        >
          <div className="stack">
            <strong>
              <bdi>{title}</bdi>
            </strong>
            {action === 'apply' ? (
              <>
                <div className="sh-summary">
                  <div className="line">
                    <UserRound size={17} />
                    <strong>{t(...currentWorker)}</strong>
                  </div>
                  <span className="small muted" dir="auto">
                    {data.workerExtra?.bio ?? summary(t)}
                  </span>
                </div>
                {data.document === 'ready' ? (
                  <label className="sh-check">
                    <input type="checkbox" checked={include} onChange={(e) => setInclude(e.target.checked)} />
                    {t(
                      'Include my enrollment letter for this opening only',
                      'إرفاق إثبات قيدي لهذه الفرصة فقط',
                    )}
                  </label>
                ) : (
                  <Documents />
                )}
                <p className="small muted">
                  {t(
                    'Your profile will be used for this application. The employer and assigned recruiter can see your name and application status.',
                    'سنستخدم ملفكِ لهذا الطلب. يمكن لصاحب العمل ومسؤول التوظيف المكلّف الاطلاع على اسمكِ وحالة طلبكِ.',
                  )}
                </p>
              </>
            ) : action === 'accept' ? (
              <JobTerms job={j} />
            ) : (
              <Notice tone="warn">
                {t(
                  'This closes your application. You cannot reapply for the same opening.',
                  'سيُغلق الطلب ولن تتمكني من التقديم مجددًا على الفرصة نفسها.',
                )}
              </Notice>
            )}
          </div>
        </Modal>
      )}
    </Inspector>
  )
}
