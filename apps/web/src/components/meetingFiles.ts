const mediaExtensions = new Set(['.wav', '.mp3', '.m4a', '.mp4', '.mpeg', '.mpga', '.ogg', '.webm', '.flac', '.mov'])
export const mediaFileTypes = [...mediaExtensions].join(',')
export const meetingFileTypes = mediaFileTypes + ',.vtt,.srt,.txt,.md,.markdown'

const stem = (file: File) => file.name.replace(/\.[^.]+$/, '').toLowerCase()
const isCaption = (file: File) => /\.(vtt|srt)$/i.test(file.name)

export function pairedRecording(file: File, files: File[]) {
  const same = files.filter(other => stem(file) === stem(other))
  const media = same.filter(isRecordingFile)
  return media.length === 1 && same.filter(isCaption).length === 1 ? media[0] : undefined
}

export type MeetingFiles =
  | { kind: 'written' | 'batch'; files: File[] }
  | { kind: 'recording'; file: File }
  | { kind: 'captions'; file?: File; media?: File }
  | { kind: 'error'; message: string }

export function selectMeetingFiles(files: File[]): MeetingFiles {
  if (files.some(file => !file.size)) return { kind: 'error', message: 'workspace.emptyFileError' }
  if (files.length > 80) return { kind: 'error', message: 'written.batchLimit' }
  if (files.length && files.every(file => /\.(txt|md|markdown)$/i.test(file.name))) {
    return { kind: 'written', files }
  }
  const media = files.filter(file => isRecordingFile(file))
  const captions = files.filter(isCaption)
  if (files.length === 1 && media.length === 1) return { kind: 'recording', file: media[0] }
  if (captions.length === 1 && media.length <= 1 && captions.length + media.length === files.length) {
    if (captions[0].size > 4 * 1024 * 1024) return { kind: 'error', message: 'captions.invalid' }
    const recording = pairedRecording(captions[0], files)
    if (!media.length || recording) return { kind: 'captions', file: captions[0], media: recording }
  }
  if (files.length > 1 && files.every(file => isRecordingFile(file) || /\.(vtt|srt|txt|md|markdown)$/i.test(file.name))) {
    return { kind: 'batch', files }
  }
  return { kind: 'error', message: 'intake.unsupported' }
}

export function isRecordingFile(file: File) {
  return mediaExtensions.has(file.name.slice(file.name.lastIndexOf('.')).toLowerCase())
}
