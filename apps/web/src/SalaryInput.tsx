import { useState } from 'react'
import { AlertTriangle, ArrowRight, FileSpreadsheet, FileUp } from 'lucide-react'
import { Button, Field, KV, Modal, Notice, Pill } from './ui'
import { useHub } from './hub'
import { type Work } from './model'
import { columns, csvLimit, header, readPayroll, type SalaryEntry } from './salary-file'
import { basePay, initialEntry, needsInput, prepareRun, review, verb, verified } from './payroll-engine'
import { contractFor } from './loop'

interface InputProps {
  job?: Work
  onClose: () => void
}

function sample(jobs: Work[]) {
  const eligible = jobs.filter((w) => verified(w) && w.pay === 'none' && w.bankReady).slice(0, 3)
  return [
    header,
    ...eligible.map((w) => {
      const input = initialEntry(w)
      return columns.map((key) => input[key]).join(',')
    }),
  ].join('\n')
}

export function SalaryInput({ job, onClose }: InputProps) {
  const { data, role, t, money, ar, mutate, person, notify } = useHub()
  const [csv, setCsv] = useState(() => (job ? '' : sample(data.jobs)))
  const [input, setInput] = useState(() => (job ? initialEntry(job) : null))
  const [preview, setPreview] = useState(false)
  const [fileError, setFileError] = useState(false)
  const [pending, setPending] = useState(false)
  const [checked, setChecked] = useState(false)
  const { rows, issues } = input ? { rows: [input], issues: [] } : readPayroll(csv, t)
  const lines = review(rows, data.jobs, t)
  const blocked = issues.length > 0 || lines.some((ln) => ln.errors.length) || !lines.length
  const flagged = lines.filter((ln) => ln.flags.length).length
  const validLines = lines.filter((ln) => !ln.errors.length)
  const total = validLines.reduce((sum, ln) => sum + ln.amount, 0)
  const disabled = blocked || Boolean(flagged && !checked)
  const heading = preview
    ? t('Review pay inputs', 'مراجعة مدخلات الرواتب')
    : input
      ? t('Salary input', 'إدخال الراتب')
      : t('Import pay inputs', 'استيراد مدخلات الرواتب')

  async function readFile(file?: File) {
    if (!file) return
    setFileError(false)
    setPending(true)
    try {
      if (file.size > csvLimit) {
        setFileError(true)
        return
      }
      setCsv(await file.text())
    } catch {
      setFileError(true)
    } finally {
      setPending(false)
    }
  }

  function submit() {
    if (disabled || role !== 'payroll') return
    let success = false
    const message =
      t('Sent for approval', 'أُرسل للاعتماد') +
      ' · ' +
      (job?.id ?? lines.length + ' ' + t('rows', 'صفوف')) +
      ' · ' +
      money(total)
    if (
      mutate(message, (draft) => {
        success = prepareRun(draft, rows, !job, role, person, t)
      })
    ) {
      if (success) onClose()
      else notify(t('Inputs changed. Review again.', 'تغيّرت المدخلات. راجعها مجدّدًا.'))
    }
  }

  if (role !== 'payroll' || (job && (!needsInput(job) || !verified(job)))) return null

  const update = (key: keyof SalaryEntry, value: string) => {
    if (input) setInput({ ...input, [key]: value })
  }

  return (
    <Modal
      title={heading}
      onClose={onClose}
      actions={
        preview ? (
          <>
            <Button
              variant="secondary"
              onClick={() => {
                setChecked(false)
                setPreview(false)
              }}
            >
              {t('Edit', 'تعديل')}
            </Button>
            <Button onClick={submit} disabled={disabled}>
              {verb('prepare', t)}
            </Button>
          </>
        ) : (
          <>
            <Button variant="quiet" onClick={onClose}>
              {t('Cancel', 'إلغاء')}
            </Button>
            <Button disabled={pending || fileError} onClick={() => setPreview(true)}>
              {input ? t('Review input', 'مراجعة المدخلات') : t('Review import', 'مراجعة الملف')}
              <ArrowRight aria-hidden size={16} className="pr-chevron" />
            </Button>
          </>
        )
      }
    >
      {preview ? (
        <div className="stack">
          <div className="pr-receipt">
            <div className="between">
              <span className="small">{t('Valid subtotal', 'إجمالي المبالغ الصحيحة')}</span>
              <Pill tone={blocked ? 'warn' : 'good'}>
                <bdi>
                  {validLines.length} / {lines.length + issues.length}
                </bdi>{' '}
                {t('valid', 'صحيح')}
              </Pill>
            </div>
            <strong className="pr-amount">
              <bdi>{money(total)}</bdi>
            </strong>
            <div className="small">
              {t('Prepared by', 'إعداد')} · {person}
            </div>
          </div>
          {blocked && (
            <Notice tone="bad" title={t('Nothing will be submitted', 'لن تُرسَل أيّ مدخلات')}>
              {t(
                'Fix all flagged rows before submitting the run.',
                'عدّل كل الصفوف التي تحتوي على أخطاء قبل إرسال الدفعة.',
              )}
            </Notice>
          )}
          {issues.length > 0 && (
            <ul className="small">
              {issues.map((error) => (
                <li key={error}>{error}</li>
              ))}
            </ul>
          )}
          {lines.map(({ w, entry, errors, flags, amount }, i) => (
            <div className="pr-check" key={i}>
              <div className="between">
                <strong>
                  {w ? (ar ? w.workerAr : w.worker) : t('Unknown placement', 'تكليف غير معروف')}
                </strong>
                <bdi className="num">{entry.placement}</bdi>
              </div>
              <div className="small muted">
                <bdi>{entry.period}</bdi> · <bdi>{entry.effective}</bdi>
              </div>
              {w && (
                <KV
                  label={t('Verified hours × placement rate', 'الساعات المُعتمدة × الأجر المتفق عليه')}
                  value={
                    <bdi>
                      {w.hours} × {money(w.rate)}
                    </bdi>
                  }
                />
              )}
              {w && !errors.length && (
                <KV label={t('Adjustment', 'التسوية')} value={<bdi>{money(amount - basePay(w))}</bdi>} />
              )}
              <div className="small">
                <bdi>{entry.source}</bdi>
                {entry.reason && (
                  <>
                    {' '}
                    · <bdi>{entry.reason}</bdi>
                  </>
                )}
              </div>
              {errors.length ? (
                <div className="small pr-danger" role="alert">
                  {errors.join(' · ')}
                </div>
              ) : (
                <KV
                  label={t('Net pay', 'صافي الراتب')}
                  value={
                    <strong>
                      <bdi>{money(amount)}</bdi>
                    </strong>
                  }
                />
              )}
              {flags.length > 0 && (
                <div className="line pr-warn small">
                  <AlertTriangle size={16} aria-hidden />
                  {flags.join(' · ')}
                </div>
              )}
            </div>
          ))}
          {!blocked && flagged > 0 && (
            <label className="pr-consent">
              <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
              {t(
                'I checked the exceptions against their sources.',
                'راجعت الحالات الاستثنائية وتحقّقت من مستنداتها.',
              )}
            </label>
          )}
          {!blocked && (
            <Notice>
              {t(
                'A second operator must approve each line before a bank file can be prepared.',
                'يجب أن يعتمد مراجع آخر كل بند قبل تجهيز ملف البنك.',
              )}
            </Notice>
          )}
        </div>
      ) : input && job ? (
        <div className="stack">
          <div className="pr-check">
            <div className="between">
              <strong>{ar ? job.workerAr : job.worker}</strong>
              <bdi>{job.id}</bdi>
            </div>
            <span className="small muted">
              {ar ? job.companyAr : job.company} · <bdi>{job.date}</bdi>
            </span>
            <KV
              label={t('Approved hours', 'الساعات المعتمدة')}
              value={
                <bdi>
                  {job.hours} × {money(job.rate)}
                </bdi>
              }
            />
            {contractFor(data, job.id) && (
              <KV label={t('Contract', 'العقد')} value={<bdi>{contractFor(data, job.id)?.id}</bdi>} />
            )}
          </div>
          <div className="pr-fields">
            <Field label={t('Pay period', 'شهر الاستحقاق')}>
              <input type="month" value={input.period} onChange={(e) => update('period', e.target.value)} />
            </Field>
            <Field label={t('Effective date', 'تاريخ السريان')}>
              <input
                type="date"
                value={input.effective}
                onChange={(e) => update('effective', e.target.value)}
              />
            </Field>
            <Field label={t('Hours', 'الساعات')}>
              <input
                inputMode="decimal"
                dir="ltr"
                value={input.hours}
                onChange={(e) => update('hours', e.target.value)}
              />
            </Field>
            <Field label={t('Rate per hour (KWD)', 'أجر الساعة (د.ك.)')}>
              <input
                inputMode="decimal"
                dir="ltr"
                value={input.rate}
                onChange={(e) => update('rate', e.target.value)}
              />
            </Field>
            <Field label={t('Adjustment (± KWD)', 'التسوية (± د.ك.)')}>
              <input
                dir="ltr"
                value={input.adjustment}
                onChange={(e) => update('adjustment', e.target.value)}
              />
            </Field>
            <Field label={t('Source reference', 'مرجع المستند')}>
              <input
                dir="auto"
                maxLength={160}
                value={input.source}
                onChange={(e) => update('source', e.target.value)}
              />
            </Field>
          </div>
          <Field label={t('Reason for adjustment or correction', 'سبب التسوية أو التصحيح')}>
            <input
              dir="auto"
              maxLength={160}
              value={input.reason}
              onChange={(e) => update('reason', e.target.value)}
            />
          </Field>
          <KV label={t('Net pay', 'صافي الراتب')} value={<bdi>{blocked ? '—' : money(total)}</bdi>} />
          {lines[0]?.errors.length ? (
            <span className="pr-danger small">{lines[0].errors.join(' · ')}</span>
          ) : null}
        </div>
      ) : (
        <div className="stack">
          <Notice title={t('Synthetic rows only', 'بيانات تجريبية فقط')}>
            {t(
              'Use placement IDs. Keep names, contacts and bank details out of the file. Up to 100 rows, 64 KB.',
              'استخدم معرّفات التكليف فقط. لا تضف أسماء أو بيانات اتصال أو معلومات بنكية. الحد الأقصى ١٠٠ صف و٦٤ كيلوبايت.',
            )}
          </Notice>
          <Field label={t('Choose a CSV file', 'اختر ملف CSV')}>
            <input
              type="file"
              disabled={pending}
              accept=".csv,text/csv"
              onChange={(e) => void readFile(e.target.files?.[0])}
            />
          </Field>
          {fileError && (
            <Notice tone="bad">
              {t(
                'Cannot read this file. Choose a CSV under 64 KB or paste the rows below.',
                'تعذّرت قراءة الملف. اختر ملف CSV أقل من ٦٤ كيلوبايت أو الصق الصفوف أدناه.',
              )}
            </Notice>
          )}
          <Field label={t('Paste or edit rows', 'لصق الصفوف أو تعديلها')}>
            <textarea
              dir="ltr"
              rows={7}
              spellCheck={false}
              className="pr-csv"
              value={csv}
              disabled={pending}
              onChange={(e) => {
                setFileError(false)
                setCsv(e.target.value)
              }}
            />
          </Field>
          <div className="line">
            <Button
              size="sm"
              disabled={pending}
              variant="secondary"
              onClick={() => {
                setFileError(false)
                setCsv(sample(data.jobs))
              }}
            >
              <FileSpreadsheet size={15} aria-hidden />
              {t('Sample rows', 'صفوف تجريبية')}
            </Button>
            <Button
              size="sm"
              disabled={pending}
              variant="quiet"
              onClick={() => {
                setFileError(false)
                setCsv(header + '\n')
              }}
            >
              <FileUp size={15} aria-hidden />
              {t('Header only', 'العناوين فقط')}
            </Button>
          </div>
          <p className="small muted">
            {t(
              'One placement per row. Enter rate and adjustment in KWD. Use ISO dates.',
              'تكليف واحد في كل صف. أدخل الأجر والتسوية بالدينار الكويتي والتواريخ بصيغة سنة-شهر-يوم.',
            )}
          </p>
        </div>
      )}
    </Modal>
  )
}
