const zh = {
  version: '版本關係', previous: '前一版', next: '後一版',
  removed: '前一版已移除。', single: '沒有其他關聯版本。', retry: '重讀版本關係', loading: '讀取中…',
  revision: '修訂來源', independent: '獨立保留', revisionHint: '選擇舊版表示這份是修訂稿。兩份都會保留，舊引文不變。',
  review: '核對舊版原文', pending: '前一份還沒成功加入，請先處理來源，或改成獨立保留。',
  existing: '相同內容已在會議庫，不會改動既有版本。可選獨立保留以重用該紀錄。',
  hasNewer: '已經有更新版本。請改選後一版，或獨立保留。', sourceMissing: '這個來源已無法使用，請重新選擇。',
}
const cn: typeof zh = {
  version: '版本关系', previous: '前一版', next: '后一版',
  removed: '前一版已移除。', single: '没有其他关联版本。', retry: '重读版本关系', loading: '读取中…',
  revision: '修订来源', independent: '独立保留', revisionHint: '选择旧版表示这份是修订稿。两份都会保留，旧引文不变。',
  review: '核对旧版原文', pending: '前一份还没成功加入，请先处理来源，或改成独立保留。',
  existing: '相同内容已在会议库，不会改动既有版本。可选独立保留以重用该记录。',
  hasNewer: '已经有更新版本。请改选后一版，或独立保留。', sourceMissing: '这个来源已无法使用，请重新选择。',
}
const en: typeof zh = {
  version: 'Record versions', previous: 'Previous version', next: 'Next version',
  removed: 'The previous version was removed.', single: 'No linked versions.', retry: 'Reload record versions', loading: 'Loading…',
  revision: 'Revision of', independent: 'Keep separate', revisionHint: 'Choose a previous version to link a revision. Both records and earlier citations stay intact.',
  review: 'Check original text', pending: 'Import the earlier file first, or choose Keep separate.',
  existing: 'An identical record already exists. Choose Keep separate to reuse it without changing its history.',
  hasNewer: 'A newer version already exists. Select the newer version or keep this one separate.',
  sourceMissing: 'The selected record is unavailable. Choose another source.',
}
export const recordLinksCopy = { zh, cn, en }
