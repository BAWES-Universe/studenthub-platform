import { useRef, useState } from 'react'
import { ArrowUpRight, CalendarDays, MapPin, Save, UsersRound } from 'lucide-react'
import { useHub } from './hub'
import { branches, makeJob, orgs, today, type Work } from './model'
import { Button, Field, KV, Logo, Modal, Notice } from './ui'

interface RequestProps {
  existing?: Work
  onCancel: () => void
  onSaved: (id: string) => void
}

/** Only the advertised amount is part of the creation form. Payroll values are private. */
function parseFils(text: string) {
  const input = text
    .trim()
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[٫,]/, '.')
  if (!/^\d{1,4}(\.\d{1,3})?$/.test(input)) return 0
  const [dinars, fraction = ''] = input.split('.')
  return Number(dinars) * 1000 + Number(fraction.padEnd(3, '0'))
}

export default function EmployerRequest({ existing, onCancel, onSaved }: RequestProps) {
  const { data, role, t, money, mutate } = useHub()
  const { org, branch } = data
  const place = branches[branch]
  const company = orgs[org]
  const owner = role === 'owner'
  const serial = data.serial
  const requested = existing ? data.employerExtra?.advertised[existing.id] : undefined
  const original = existing ?? {
    title: branch === 0 ? 'Guest host' : 'Event host',
    titleAr: branch === 0 ? 'استقبال ضيوف' : 'استقبال وتنظيم فعالية',
    description: 'Welcome guests, manage the check-in list and guide visitors to their seats.',
    descriptionAr: 'استقبال الضيوف، وتسجيل الحضور، وإرشاد الزوّار إلى مقاعدهم.',
  }
  const [title, setTitle] = useState<string>()
  const [description, setDescription] = useState<string>()
  const [date, setDate] = useState(existing?.date ?? today)
  const [start, setStart] = useState(existing?.start ?? '16:00')
  const [end, setEnd] = useState(existing?.end ?? '21:00')
  const [count, setCount] = useState(String(existing?.count ?? 1))
  const [wage, setWage] = useState((requested ?? 3000) / 1000 + '')
  const [error, setError] = useState('')
  const [review, setReview] = useState(false)
  const locked = useRef(false)
  const rate = parseFils(wage)
  const label = title ?? t(original.title, original.titleAr)
  const notes = description ?? t(original.description, original.descriptionAr)
  const fieldsValid = () => {
    if (!label.trim() || !notes.trim()) return t('Add a title and duties.', 'أدخل المسمّى الوظيفي والمهام.')
    if (!date || date < today || !start || !end || end <= start)
      return t(
        'Choose today or later, with an end time after the start on the same day.',
        'اختر اليوم أو تاريخًا لاحقًا، وحدّد نهاية الدوام بعد بدايته في اليوم نفسه.',
      )
    if (!Number.isInteger(+count) || +count < 1 || +count > 10000)
      return t('Enter a whole number of openings from 1 to 10,000.', 'أدخل عددًا صحيحًا للشواغر بين ١ و١٠٬٠٠٠.')
    if (!rate)
      return t(
        'Enter a positive rate with up to three decimal places.',
        'أدخل أجرًا موجبًا بثلاث منازل عشرية كحد أقصى.',
      )
    return ''
  }
  function save(publish: boolean) {
    const validation = fieldsValid()
    if (validation) {
      setError(validation)
      return
    }
    if (locked.current || (publish && !owner) || (!owner && (role !== 'delegate' || !data.delegateEnabled)))
      return
    if (existing && (existing.status !== 'draft' || existing.org !== org || existing.branch !== branch))
      return
    locked.current = true
    const job = existing ?? makeJob(serial)
    const message = publish ? t('Request opened', 'فُتح باب التقديم') : t('Draft saved', 'حُفظت المسوّدة')
    const saved = mutate(`${message} · ${job.id}`, (draft) => {
      if (draft.org !== org || draft.branch !== branch || (!owner && !draft.delegateEnabled)) return
      const current = existing
        ? draft.jobs.find(
            (x) => x.id === existing.id && x.org === org && x.branch === branch && x.status === 'draft',
          )
        : undefined
      if (existing && !current) return
      if (!existing && (draft.serial !== serial || draft.jobs.some((x) => x.id === job.id))) return
      const change: Work = {
        ...(current ?? job),
        org,
        branch,
        company: company.name,
        companyAr: company.ar,
        location: place[0],
        locationAr: place[1],
        title: title?.trim() ?? original.title,
        titleAr: title?.trim() ?? original.titleAr,
        description: description?.trim() ?? original.description,
        descriptionAr: description?.trim() ?? original.descriptionAr,
        count: +count,
        rate,
        date,
        start,
        end,
        assigned: false,
        status: publish ? 'open' : 'draft',
        source: existing?.source ?? (owner ? 'employer' : 'delegate'),
      }
      if (current) Object.assign(current, change)
      else {
        draft.jobs.unshift(change)
        draft.serial++
      }
      draft.employerExtra ??= { advertised: {}, prepared: {}, signed: {} }
      if (publish) {
        draft.active = job.id
        delete draft.employerExtra.advertised[job.id]
      } else draft.employerExtra.advertised[job.id] = rate
    })
    if (saved) onSaved(job.id)
    else locked.current = false
  }

  return (
    <Modal
      title={
        review
          ? t('Review request', 'مراجعة الطلب')
          : existing
            ? t('Edit draft', 'تعديل المسوّدة')
            : t('New request', 'طلب توظيف جديد')
      }
      onClose={onCancel}
      actions={
        <div className="emp-form-buttons">
          {review && (
            <Button variant="quiet" onClick={() => setReview(false)}>
              {t('Edit', 'تعديل')}
            </Button>
          )}
          {!review && (
            <Button
              variant="secondary"
              onClick={() => {
                const issue = fieldsValid()
                setError(issue)
                if (!issue) setReview(true)
              }}
            >
              {t('Review', 'مراجعة')}
            </Button>
          )}
          <Button variant={owner ? 'secondary' : 'primary'} onClick={() => save(false)}>
            <Save size={16} />
            {t('Save draft', 'حفظ المسوّدة')}
          </Button>
          {owner && (
            <Button onClick={() => save(true)}>
              {existing || review
                ? t('Open for applications', 'فتح باب التقديم')
                : t('Create and open', 'إنشاء وفتح الطلب')}
              <ArrowUpRight size={16} />
            </Button>
          )}
        </div>
      }
    >
      <div className="stack">
        <div className="line">
          <Logo n={org} />
          <div>
            <strong>{t(company.name, company.ar)}</strong>
            <div className="small muted line">
              <MapPin size={14} />
              {t(place[0], place[1])}
            </div>
          </div>
        </div>
        {!owner && (
          <Notice>
            {t(
              'Your draft goes to the owner to review and open.',
              'تُعرض المسوّدة على صاحب العمل لمراجعتها وفتح باب التقديم.',
            )}
          </Notice>
        )}
        {review ? (
          <section className="emp-review tight">
            <strong dir="auto">{label}</strong>
            <div className="muted small" dir="auto">
              {notes}
            </div>
            <KV label={t('Openings', 'الشواغر')} value={<bdi>{count}</bdi>} />
            <KV
              label={t('Shift', 'الوردية')}
              value={
                <bdi>
                  {date} · {start} – {end}
                </bdi>
              }
            />
            <KV label={t('Advertised hourly rate', 'الأجر المعلن للساعة')} value={<bdi>{money(rate)}</bdi>} />
          </section>
        ) : (
          <>
            <Field label={t('Position title', 'المسمّى الوظيفي')}>
              <input
                dir="auto"
                autoComplete="off"
                maxLength={90}
                value={label}
                onChange={(e) => setTitle(e.target.value)}
              />
            </Field>
            <div className="emp-form-pair">
              <Field label={t('Date', 'التاريخ')}>
                <input
                  lang="en"
                  type="date"
                  min={today}
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                />
              </Field>
              <Field label={t('Openings', 'عدد الشواغر')}>
                <input
                  inputMode="numeric"
                  type="number"
                  min="1"
                  max="10000"
                  value={count}
                  onChange={(e) => setCount(e.target.value)}
                />
              </Field>
              <Field label={t('Starts', 'بداية الدوام')}>
                <input
                  lang="en"
                  dir="ltr"
                  type="time"
                  value={start}
                  onChange={(e) => setStart(e.target.value)}
                />
              </Field>
              <Field label={t('Ends', 'نهاية الدوام')}>
                <input lang="en" dir="ltr" type="time" value={end} onChange={(e) => setEnd(e.target.value)} />
              </Field>
            </div>
            <Field label={t('Advertised hourly rate (KWD)', 'الأجر المعلن للساعة (د.ك)')}>
              <input inputMode="decimal" dir="ltr" value={wage} onChange={(e) => setWage(e.target.value)} />
            </Field>
            <Field label={t('Duties', 'المهام')}>
              <textarea
                dir="auto"
                maxLength={600}
                rows={2}
                value={notes}
                onChange={(e) => setDescription(e.target.value)}
              />
            </Field>
            <div className="line muted small">
              <CalendarDays size={15} />
              {t('Kuwait time', 'بتوقيت الكويت')}
              <UsersRound size={15} />
              {owner
                ? t('Opening makes this visible to applicants.', 'تظهر الفرصة للمتقدّمين عند فتح الطلب.')
                : t('Only your team sees a draft.', 'المسوّدة ظاهرة لفريقك فقط.')}
            </div>
          </>
        )}
        {error && (
          <div role="alert">
            <Notice tone="bad">{error}</Notice>
          </div>
        )}
      </div>
    </Modal>
  )
}
