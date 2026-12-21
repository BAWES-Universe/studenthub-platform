import { useEffect, useState } from 'react'
import {
  Archive,
  ArrowUpRight,
  BookOpen,
  CheckCheck,
  CircleAlert,
  ClipboardCheck,
  Database,
  FileClock,
  Inbox,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
} from 'lucide-react'
import { useHub } from './hub'
import { Button, Empty, Field, Inspector, KV, Modal, Notice, Page, Panel, Pill, Row, Tabs } from './ui'
import {
  ensureAdmin,
  hasName,
  localeName,
  matches,
  referenceSeed,
  type Reference,
  type Triage,
} from './adminData'
import type { Data, T } from './model'

export function exceptionQueue(data: Data, t: T) {
  const tasks = [
    {
      id: 3,
      title: t('Verify delegate scope', 'مراجعة نطاق المندوب'),
      team: t('Access team', 'فريق الصلاحيات'),
      description: t(
        'Check that P-701 can prepare time entries without approving them.',
        'تأكّد من قدرة العضو P-701 على إعداد كشوف الدوام دون اعتمادها.',
      ),
      target: ['people', 'person-0'],
    },
    {
      id: 8,
      title: t('Check a branch listing', 'مراجعة بيانات أحد الفروع'),
      team: t('Directory team', 'فريق دليل المؤسسات'),
      description: t(
        'Check the store list in ORG-002 before adding a new location.',
        'راجع قائمة فروع المؤسسة ORG-002 قبل إضافة فرع جديد.',
      ),
      target: ['organizations', 'org-1'],
    },
    {
      id: 14,
      title: t('Review invitation backlog', 'مراجعة الدعوات المعلّقة'),
      team: t('Access team', 'فريق الصلاحيات'),
      description: t(
        'Check outstanding invitations with the organization owner. Cancel those no longer needed.',
        'راجع الدعوات المعلّقة مع صاحب المؤسسة وألغِ الدعوات التي لم تعد مطلوبة.',
      ),
      target: ['access'],
    },
    {
      id: 20,
      title: t('Check bilingual area names', 'مراجعة أسماء المناطق باللغتين'),
      team: t('Directory team', 'فريق دليل المؤسسات'),
      description: t(
        'Check the Arabic and English spelling before introducing a new area.',
        'تحقّق من كتابة اسم المنطقة بالعربية والإنجليزية قبل إضافتها.',
      ),
      target: ['reference'],
    },
  ]
  return tasks.map((task) => {
    const triage: Triage = data.adminExtra?.triage[task.id] ?? { state: 'open' }
    return { ...task, ...triage }
  })
}

function Exceptions() {
  const { t, data, person, open, detail, mutate, go } = useHub()
  const [tab, setTab] = useState('open')
  const queue = exceptionQueue(data, t)
  const selected = queue.find((task) => 'exception-' + task.id === detail)
  const [editing, setEditing] = useState<'escalated' | 'resolved'>()
  const [note, setNote] = useState('')
  useEffect(() => {
    setEditing(undefined)
    setNote('')
  }, [detail])
  const labels = {
    open: t('Open', 'مفتوحة'),
    escalated: t('Escalated', 'مُحالة'),
    resolved: t('Closed', 'مغلقة'),
  }
  const filtered = queue.filter((e) => e.state === tab)
  function update(next: Triage, label: string) {
    if (!selected) return
    const ok = mutate(label + ' · OP-' + selected.id + (next.note ? ' · ' + next.note : ''), (d) => {
      ensureAdmin(d).triage[selected.id] = next
    })
    if (ok) {
      setEditing(undefined)
      setNote('')
    }
  }
  return (
    <Page
      title={t('Operational exceptions', 'حالات المتابعة')}
      sub={t(
        'Assign a reviewer, route a problem or record a resolution.',
        'حدّد مسؤول المراجعة، أو أحِل الحالة، أو سجّل الحل.',
      )}
    >
      <Panel>
        <Tabs
          items={Object.entries(labels).map(([id, label]) => ({
            id,
            label,
            count: queue.filter((e) => e.state === id).length,
          }))}
          value={tab}
          onChange={setTab}
        />
        {!filtered.length ? (
          <Empty title={t('No cases here', 'لا توجد حالات هنا')} />
        ) : (
          <div className="list">
            {filtered.map((row) => (
              <Row
                key={row.id}
                id={'exception-' + row.id}
                title={row.title}
                start={
                  <span className="adBadge">
                    <CircleAlert size={17} />
                  </span>
                }
                sub={
                  <>
                    <bdi>OP-{row.id}</bdi> · {row.owner ?? t('Unassigned', 'لم يُحدّد المسؤول')}
                  </>
                }
                end={
                  <Pill
                    tone={row.state === 'escalated' ? 'warn' : row.state === 'resolved' ? 'good' : 'neutral'}
                  >
                    {labels[row.state]}
                  </Pill>
                }
                onClick={() => open('exception-' + row.id)}
              />
            ))}
          </div>
        )}
      </Panel>
      {detail && !selected && (
        <Inspector title={t('Record unavailable', 'السجل غير متاح')}>
          <p>404</p>
        </Inspector>
      )}
      {selected && (
        <Inspector title={selected.title} sub={'OP-' + selected.id}>
          <div className="stack adminScope">
            <KV label={t('State', 'الحالة')} value={labels[selected.state]} />
            <KV label={t('Owner', 'المسؤول')} value={selected.owner ?? t('Unassigned', 'لم يُحدّد المسؤول')} />
            <Notice title={t('Follow-up', 'المطلوب')}>{selected.description}</Notice>
            {selected.note && (
              <p dir="auto" className="adStore">
                {selected.note}
              </p>
            )}
            {selected.target[0] && (
              <Button variant="secondary" onClick={() => go(selected.target[0], selected.target[1])}>
                {t('Open related record', 'عرض السجل المرتبط')}
                <ArrowUpRight size={16} />
              </Button>
            )}
            {selected.state === 'open' && !selected.owner && (
              <Button
                onClick={() => update({ state: 'open', owner: person }, t('Assigned to me', 'أُسندت إليّ'))}
              >
                <Inbox size={17} />
                {t('Take ownership', 'تولّي المتابعة')}
              </Button>
            )}
            {selected.state === 'open' && (
              <Button variant="secondary" onClick={() => setEditing('escalated')}>
                {t('Escalate', 'إحالة الحالة')}
              </Button>
            )}
            {selected.state !== 'resolved' && (
              <Button variant="secondary" onClick={() => setEditing('resolved')}>
                <CheckCheck size={17} />
                {t('Record resolution', 'تسجيل الحل')}
              </Button>
            )}
            {selected.state === 'resolved' && (
              <Button
                variant="secondary"
                onClick={() => update({ state: 'open', owner: person }, t('Reopened', 'أُعيد فتح الحالة'))}
              >
                <RotateCcw size={17} />
                {t('Reopen', 'إعادة فتح')}
              </Button>
            )}
            {editing && (
              <Modal
                title={
                  editing === 'escalated'
                    ? t('Escalate', 'إحالة الحالة')
                    : t('Record resolution', 'تسجيل الحل')
                }
                onClose={() => {
                  setEditing(undefined)
                  setNote('')
                }}
                actions={
                  <Button
                    disabled={!note.trim()}
                    onClick={() =>
                      update(
                        {
                          state: editing,
                          owner: editing === 'escalated' ? selected.team : person,
                          note: note.trim(),
                        },
                        labels[editing],
                      )
                    }
                  >
                    {t('Confirm', 'تأكيد')}
                  </Button>
                }
              >
                <div className="stack">
                  {editing === 'escalated' && (
                    <KV label={t('Route to', 'الإحالة إلى')} value={selected.team} />
                  )}
                  <Field
                    label={
                      editing === 'escalated'
                        ? t('What needs attention?', 'ما الذي يحتاج إلى متابعة؟')
                        : t('What changed?', 'ما الذي تغيّر؟')
                    }
                  >
                    <textarea
                      dir="auto"
                      rows={3}
                      maxLength={170}
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                    />
                  </Field>
                </div>
              </Modal>
            )}
          </div>
        </Inspector>
      )}
    </Page>
  )
}

function AuditLog() {
  const { data, t, open, detail } = useHub()
  const [term, setTerm] = useState('')
  // A grant administrator gets only the admin event projection, never the
  // full support, recruitment or financial event streams.
  const entries = data.audit.filter((e) => e.role === 'admin')
  const summary = (id: string, message: string) =>
    id === 'E-700' ? t('Delegate access reviewed', 'مراجعة صلاحيات المندوب') + ' · ' + message : message
  const rows = entries.filter((e) => matches(term, e.id, e.actor, summary(e.id, e.message)))
  const selected = entries.find((e) => e.id === detail)
  return (
    <Page
      title={t('Audit log', 'سجل التدقيق')}
      sub={t(
        'Administrative events only. Times are shown in Kuwait time.',
        'إجراءات الإدارة فقط. جميع الأوقات بتوقيت الكويت.',
      )}
    >
      <Panel>
        <div className="adLookup">
          <Search size={17} />
          <input
            type="search"
            aria-label={t('Search audit log', 'البحث في سجل التدقيق')}
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            placeholder={t('Person, action or receipt', 'الشخص أو الإجراء أو رقم السجل')}
          />
        </div>
        {rows.length ? (
          <div className="list">
            {rows.map((e) => (
              <Row
                key={e.id}
                id={e.id}
                title={<bdi>{summary(e.id, e.message)}</bdi>}
                sub={
                  <>
                    <bdi>{e.actor}</bdi> · <bdi>{e.id}</bdi>
                  </>
                }
                start={
                  <span className="adBadge">
                    <FileClock size={17} />
                  </span>
                }
                end={<bdi className="small num">{e.time}</bdi>}
                onClick={() => open(e.id)}
              />
            ))}
          </div>
        ) : (
          <Empty title={t('No matching entries', 'لا توجد سجلات مطابقة')} />
        )}
      </Panel>
      {detail && !selected && (
        <Inspector title={t('Record unavailable', 'السجل غير متاح')}>
          <p>404</p>
        </Inspector>
      )}
      {selected && (
        <Inspector title={t('Audit entry', 'سجل الإجراء')} sub={selected.id}>
          <div className="stack adminScope">
            <KV label={t('Performed by', 'نفّذ الإجراء')} value={selected.actor} />
            <KV label={t('Workspace', 'مساحة العمل')} value={t('Administration', 'الإدارة')} />
            <KV label={t('Kuwait time', 'توقيت الكويت')} value={<bdi>{selected.time}</bdi>} />
            <div className="adStore">
              <bdi>{summary(selected.id, selected.message)}</bdi>
            </div>
            <div className="muted small line">
              <ShieldCheck size={16} />
              {t('Read-only receipt', 'سجل للقراءة فقط')}
            </div>
          </div>
        </Inspector>
      )}
    </Page>
  )
}

function Catalogue() {
  const { t, data, open, detail, mutate } = useHub()
  const entries = data.adminExtra?.catalogue ?? referenceSeed
  const [group, setGroup] = useState<Reference['group']>('areas')
  const [edit, setEdit] = useState<Reference>()
  const [toggle, setToggle] = useState(false)
  const [review, setReview] = useState(false)
  useEffect(() => {
    setToggle(false)
    setEdit(undefined)
    setReview(false)
  }, [detail])
  const labels = {
    areas: t('Areas', 'المناطق'),
    brands: t('Brands', 'العلامات التجارية'),
    degrees: t('Degrees', 'المؤهلات'),
    tags: t('Tags', 'الوسوم'),
  }
  const filtered = entries.filter((r) => r.group === group)
  const selected = entries.find((r) => 'ref-' + r.id === detail)
  const duplicate =
    edit &&
    hasName(
      entries.filter((row) => row.group === edit.group && row.id !== edit.id),
      edit.name,
      edit.ar,
    )
  const allowed = edit && /[a-zA-Z0-9]/.test(edit.name) && /[ء-ي]/.test(edit.ar) && !duplicate
  const toggleText = selected?.archived
    ? t('Restore entry', 'استعادة القيمة')
    : t('Archive entry', 'أرشفة القيمة')
  const cancel = () => {
    setEdit(undefined)
    setReview(false)
  }
  function commit() {
    if (!edit || !review || !allowed) return
    const row = { ...edit, name: edit.name.trim(), ar: edit.ar.trim() }
    const msg = labels[row.group] + ' · ' + localeName(row, t) + ' · ' + t('Saved', 'حُفظت')
    if (
      mutate(msg, (draft) => {
        ensureAdmin(draft).catalogue[row.id] = row
      })
    ) {
      cancel()
      open('ref-' + row.id)
    }
  }
  return (
    <Page
      title={t('Reference data', 'البيانات المرجعية')}
      sub={t(
        'Keep labels consistent in English and Arabic.',
        'وحّد التسميات في الواجهتين العربية والإنجليزية.',
      )}
      actions={
        <Button onClick={() => setEdit({ id: entries.length, group, name: '', ar: '', archived: false })}>
          <Plus size={17} />
          {t('New entry', 'إضافة قيمة')}
        </Button>
      }
    >
      <Panel>
        <Tabs
          value={group}
          onChange={(id) => setGroup(id as Reference['group'])}
          items={Object.entries(labels).map(([id, label]) => ({
            id,
            label,
            count: entries.filter((e) => e.group === id).length,
          }))}
        />
        <div className="list">
          {filtered.map((e) => (
            <Row
              key={e.id}
              id={'ref-' + e.id}
              start={
                <span className="adBadge">
                  <Database size={17} />
                </span>
              }
              title={<bdi>{localeName(e, t)}</bdi>}
              sub={<bdi>{t(e.ar, e.name)}</bdi>}
              end={
                e.archived ? (
                  <Pill>{t('Archived', 'مؤرشفة')}</Pill>
                ) : (
                  <Pill tone="good">{t('Active', 'نشطة')}</Pill>
                )
              }
              onClick={() => open('ref-' + e.id)}
            />
          ))}
        </div>
      </Panel>
      {detail && !selected && (
        <Inspector title={t('Record unavailable', 'السجل غير متاح')}>
          <p>404</p>
        </Inspector>
      )}
      {selected && (
        <Inspector title={localeName(selected, t)} sub={labels[selected.group]}>
          <div className="stack">
            <KV label={t('English', 'الإنجليزية')} value={<bdi>{selected.name}</bdi>} />
            <KV label={t('Arabic', 'العربية')} value={<bdi>{selected.ar}</bdi>} />
            <Button variant="secondary" onClick={() => setEdit({ ...selected })}>
              <Pencil size={16} />
              {t('Edit labels', 'تعديل التسميات')}
            </Button>
            <Button variant="secondary" onClick={() => setToggle(true)}>
              <Archive size={16} />
              {toggleText}
            </Button>
            {toggle && (
              <Modal
                title={toggleText}
                onClose={() => setToggle(false)}
                actions={
                  <Button
                    onClick={() => {
                      if (
                        mutate(toggleText + ' · ' + localeName(selected, t), (d) => {
                          ensureAdmin(d).catalogue[selected.id].archived = !selected.archived
                        })
                      )
                        setToggle(false)
                    }}
                  >
                    {t('Confirm', 'تأكيد')}
                  </Button>
                }
              >
                <KV label={labels[selected.group]} value={localeName(selected, t)} />
                <Notice>
                  {t('Existing records keep their original labels.', 'لن تتغيّر تسميات السجلات السابقة.')}
                </Notice>
              </Modal>
            )}
          </div>
        </Inspector>
      )}
      {edit && (
        <Modal
          title={review ? t('Check labels', 'مراجعة التسميات') : labels[edit.group]}
          onClose={cancel}
          actions={
            review ? (
              <>
                <Button variant="quiet" onClick={() => setReview(false)}>
                  {t('Back', 'رجوع')}
                </Button>
                <Button onClick={commit}>
                  <ClipboardCheck size={17} />
                  {t('Save', 'حفظ')}
                </Button>
              </>
            ) : (
              <Button disabled={!allowed} onClick={() => setReview(true)}>
                <BookOpen size={17} />
                {t('Review', 'مراجعة')}
              </Button>
            )
          }
        >
          <div className="stack">
            {review ? (
              <>
                <KV label={t('English', 'الإنجليزية')} value={<bdi>{edit.name}</bdi>} />
                <KV label={t('Arabic', 'العربية')} value={<bdi>{edit.ar}</bdi>} />
              </>
            ) : (
              <>
                <Field label={t('English label', 'التسمية بالإنجليزية')}>
                  <input
                    dir="ltr"
                    value={edit.name}
                    onChange={(e) => setEdit({ ...edit, name: e.target.value })}
                    maxLength={48}
                  />
                </Field>
                <Field label={t('Arabic label', 'التسمية بالعربية')}>
                  <input
                    dir="rtl"
                    value={edit.ar}
                    onChange={(e) => setEdit({ ...edit, ar: e.target.value })}
                    maxLength={48}
                  />
                </Field>
                {duplicate && (
                  <Notice tone="warn">
                    {t('This label is already in the catalogue.', 'هذه التسمية موجودة مسبقًا.')}
                  </Notice>
                )}
              </>
            )}
          </div>
        </Modal>
      )}
    </Page>
  )
}

export function AdminOperations() {
  const { screen } = useHub()
  return screen === 'reference' ? <Catalogue /> : screen === 'audit' ? <AuditLog /> : <Exceptions />
}
