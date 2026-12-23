import { meetingCopy } from './meeting'
import { workspaceCopy } from './workspace'
import { captionCopy } from './captions'
import { writtenCopy } from './written'
import { deskCopy } from './desk'

export const resources = {
  'zh-TW': { translation: {
    ...meetingCopy.zh, ...workspaceCopy.zh, written: writtenCopy.zh, captions: captionCopy.zh,
    desk: deskCopy.zh,
    deskSearch: {
      label: '搜尋案件夾或錄音章節', results: '搜尋結果', original: '在會議原話中搜尋', empty: '沒有找到含「{{query}}」的案件夾或錄音章節。', back: '回到「{{query}}」的搜尋結果',
      case: '案件夾', chapter: '錄音章節',
    },
    intake: {
      title: '加入會議', addToCase: '加入會議到本案', choose: '選擇或拖入會議檔案', formats: '錄音、影片、VTT／SRT 字幕，或 TXT／Markdown 紀錄',
      paste: '貼上文字紀錄',
      unsupported: '這個格式無法處理。請選錄音、影片、VTT、SRT、TXT 或 Markdown。', replace: '更換檔案', removeRecording: '移除這份錄音',
    },
    shell: {
      home: 'Meethen 工作台', meetings: '會議紀錄', actions: '待辦事項',
      navigation: '主要導覽', recent: '最近會議', system: '本機系統', systemData: '系統與資料', local: '紀錄存於本機',
      skip: '跳至主要內容', openMenu: '開啟導覽', closeMenu: '關閉導覽',
      notFound: '找不到這個頁面', backToMeetings: '回到會議紀錄',
    },
    status: {
      queued: '等待處理', transcribing: '轉錄中', aligning: '正在對齊講者與逐字稿', analyzing: '整理重點中',
      ready: '已整理', failed: '處理失敗', archived: '已封存', draft: '尚未核對', confirmed: '已核對',
      rejected: '已排除', open: '待完成', in_progress: '進行中', done: '已完成', cancelled: '已取消',
    },
  }},
  'zh-CN': { translation: {
    ...meetingCopy.cn, ...workspaceCopy.cn, written: writtenCopy.cn, captions: captionCopy.cn,
    desk: deskCopy.cn,
    deskSearch: {
      label: '搜索案件夹或录音章节', results: '搜索结果', original: '在会议原话中搜索', empty: '没有找到含「{{query}}」的案件夹或录音章节。', back: '回到「{{query}}」的搜索结果',
      case: '案件夹', chapter: '录音章节',
    },
    intake: {
      title: '加入会议', addToCase: '加入会议到本案', choose: '选择或拖入会议文件', formats: '录音、视频、VTT／SRT 字幕，或 TXT／Markdown 记录',
      paste: '粘贴文字记录',
      unsupported: '这个格式无法处理。请选录音、视频、VTT、SRT、TXT 或 Markdown。', replace: '更换文件', removeRecording: '移除这份录音',
    },
    shell: {
      home: 'Meethen 工作台', meetings: '会议记录', actions: '待办事项',
      navigation: '主要导航', recent: '最近会议', system: '本地系统', systemData: '系统与数据', local: '记录存于本地',
      skip: '跳至主要内容', openMenu: '打开导航', closeMenu: '关闭导航',
      notFound: '找不到这个页面', backToMeetings: '回到会议记录',
    },
    status: {
      queued: '等待处理', transcribing: '转写中', aligning: '正在对齐发言人与转写稿', analyzing: '整理重点中',
      ready: '已整理', failed: '处理失败', archived: '已封存', draft: '尚未核对', confirmed: '已核对',
      rejected: '已排除', open: '待完成', in_progress: '进行中', done: '已完成', cancelled: '已取消',
    },
  }},
  en: { translation: {
    ...meetingCopy.en, ...workspaceCopy.en, written: writtenCopy.en, captions: captionCopy.en,
    desk: deskCopy.en,
    deskSearch: {
      label: 'Search case folders or audio chapters', results: 'Search results', original: 'Search meeting passages', empty: 'No folder or chapter contains “{{query}}”.', back: 'Back to results for “{{query}}”',
      case: 'Case', chapter: 'Audio chapter',
    },
    intake: {
      title: 'Add meeting', addToCase: 'Add meeting to case', choose: 'Choose or drop meeting files', formats: 'Audio, video, VTT or SRT captions, and TXT or Markdown notes',
      paste: 'Paste written notes',
      unsupported: 'Choose an audio, video, VTT, SRT, TXT or Markdown file.', replace: 'Change file', removeRecording: 'Remove this recording',
    },
    shell: {
      home: 'Meethen desk', meetings: 'Meetings', actions: 'Action items',
      navigation: 'Main navigation', recent: 'Recent meetings', system: 'Local system', systemData: 'System and data', local: 'Records stored locally',
      skip: 'Skip to content', openMenu: 'Open navigation', closeMenu: 'Close navigation',
      notFound: 'Page not found', backToMeetings: 'Back to meetings',
    },
    status: {
      queued: 'Queued', transcribing: 'Transcribing', aligning: 'Aligning speaker labels with the transcript', analyzing: 'Organizing notes',
      ready: 'Ready', failed: 'Processing failed', archived: 'Archived', draft: 'Not reviewed', confirmed: 'Reviewed',
      rejected: 'Excluded', open: 'To do', in_progress: 'In progress', done: 'Completed', cancelled: 'Cancelled',
    },
  }},
}
