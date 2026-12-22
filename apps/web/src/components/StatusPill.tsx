import type { MeetingStatus, ReviewStatus } from '../types'
import { useTranslation } from 'react-i18next'

export function StatusPill({ status }: { status: MeetingStatus | ReviewStatus | string }) {
  const { t } = useTranslation()
  return <span className={`status-pill status-${status}`}>{t(`status.${status}`, { defaultValue: status })}</span>
}
