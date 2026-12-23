const zh = {
  onlyAudio: '只看有原音', playable: '有原音', textOnly: '僅字幕', noAudioResults: '沒有符合的有聲會議', clearAudio: '顯示所有會議',
  open: '匯入字幕', heading: '匯入時間軸字幕', close: '關閉字幕匯入', file: '字幕檔（VTT 或 SRT）',
  intro: '保留字幕的原話、講者與時間。附上對應的錄音，就能從任一句開始聽。',
  recording: '對應的錄音（選填）', attribution: '來源與授權署名', source: '原始來源網址',
  import: '匯入字幕', busy: '匯入中…', error: '匯入失敗。可保留已選的檔案再試。',
  invalid: '請選擇 UTF-8 編碼的 VTT 或 SRT 字幕檔，大小在 4 MiB 以內。',
  archive: '時間軸字幕', export: '下載原字幕檔', listen: '從 {{time}} 開始聽', overlap: '字幕時段重疊',
  pause: '暫停回聽 {{time}}', playError: '目前無法回聽這一段，請檢查錄音播放器。', originalTab: '時間軸字幕', sourceLink: '開啟原始來源',
}
const cn: typeof zh = {
  onlyAudio: '只看有原音', playable: '有原音', textOnly: '仅字幕', noAudioResults: '没有符合的有声会议', clearAudio: '显示所有会议',
  open: '导入字幕', heading: '导入时间轴字幕', close: '关闭字幕导入', file: '字幕文件（VTT 或 SRT）',
  intro: '保留字幕的原话、发言人与时间。附上对应的录音，就能从任一句开始听。',
  recording: '对应的录音（选填）', attribution: '来源与授权署名', source: '原始来源网址',
  import: '导入字幕', busy: '导入中…', error: '导入失败。可保留已选的文件再试。',
  invalid: '请选择 UTF-8 编码的 VTT 或 SRT 字幕文件，大小在 4 MiB 以内。',
  archive: '时间轴字幕', export: '下载原字幕文件', listen: '从 {{time}} 开始听', overlap: '字幕时段重叠',
  pause: '暂停回听 {{time}}', playError: '目前无法回听这一段，请检查录音播放器。', originalTab: '时间轴字幕', sourceLink: '打开原始来源',
}
const en: typeof zh = {
  onlyAudio: 'Has audio', playable: 'Audio available', textOnly: 'Captions only', noAudioResults: 'No matching recordings', clearAudio: 'Show all meetings',
  open: 'Import captions', heading: 'Import timed captions', close: 'Close caption import', file: 'Caption file (VTT or SRT)',
  intro: 'Keep the caption text, speakers and timing. Add the matching recording to listen from any passage.',
  recording: 'Matching recording (optional)', attribution: 'Credit and license', source: 'Original source URL',
  import: 'Import captions', busy: 'Importing…', error: 'Import failed. Your files are still selected.',
  invalid: 'Choose a UTF-8 VTT or SRT caption file up to 4 MiB.',
  archive: 'Timed captions', export: 'Download original caption file', listen: 'Listen from {{time}}', overlap: 'Overlapping captions',
  pause: 'Pause playback from {{time}}', playError: 'Unable to play this passage. Check the audio player.', originalTab: 'Timed captions', sourceLink: 'Open original source',
}
export const captionCopy = { zh, cn, en }
