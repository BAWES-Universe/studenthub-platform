import { ArrowUpRight, ChevronRight, Clock3, FilePenLine, UsersRound } from 'lucide-react'
import { useHub } from './hub'

interface OverviewProps {
  total: number
  filled: number
  draftCount: number
  newCount: number
  sheetCount: number
  onFilter: (key: string) => void
}

/** Segments refer to the share of posted openings with a placement in this store. */
export function EmployerOverview({
  total,
  filled,
  draftCount,
  newCount,
  sheetCount,
  onFilter,
}: OverviewProps) {
  const { go, t, role } = useHub()
  const fraction = total ? filled / total : 0
  const delegated = role === 'delegate'
  const items = [
    { id: 'draft', n: draftCount, icon: FilePenLine, title: t('Request drafts', 'مسوّدات التوظيف') },
    { id: 'applied', n: newCount, icon: UsersRound, title: t('New applications', 'طلبات المتقدّمين الجديدة') },
    {
      id: 'time',
      n: sheetCount,
      icon: Clock3,
      title: delegated ? t('Prepare timesheets', 'تجهيز كشوف الدوام') : t('Time approvals', 'اعتماد الساعات'),
    },
  ]
  return (
    <div className="emp-overview">
      <button className="emp-coverage" type="button" onClick={() => go('team')}>
        <span className="emp-meter">
          <svg viewBox="0 0 40 40" aria-hidden="true">
            <circle cx="20" cy="20" r="15" fill="none" stroke="currentColor" strokeOpacity="0.28" strokeWidth="3.5" />
            <circle
              cx="20"
              cy="20"
              r="15"
              fill="none"
              stroke="#e4f56b"
              strokeWidth="3.5"
              strokeLinecap="round"
              strokeDasharray={`${fraction * 94.2} 94.2`}
              transform="rotate(-90 20 20)"
            />
          </svg>
          <bdi className="num">{total ? `${Math.round(fraction * 100)}%` : '—'}</bdi>
        </span>
        <span className="emp-overview-copy">
          <span>{t('Staffing coverage', 'تغطية الشواغر')}</span>
          <strong>
            {total
              ? t(`${filled} of ${total} filled`, `تم شغل ${filled} من ${total}`)
              : t('No openings', 'لا توجد شواغر')}
          </strong>
          <span>
            {t('View team', 'عرض الفريق')}
            <ArrowUpRight size={15} />
          </span>
        </span>
      </button>
      <div className="emp-priority">
        {items.map(({ id, n, icon: Icon, title }) => (
          <button type="button" key={id} onClick={() => (id === 'time' ? go('time') : onFilter(id))}>
            <Icon size={16} />
            <span>{title}</span>
            <bdi className="num">{n}</bdi>
            <ChevronRight size={15} />
          </button>
        ))}
      </div>
    </div>
  )
}
