import type { Translations } from './types'

export const zhHantOrbit: Translations['settings']['orbit'] = {
  ambientVision: {
    title: '環境視覺',
    buffer: '螢幕記憶體緩衝區',
    continuous: '持續視覺模型',
    endpoint: '端點 URL',
    model: '模型名稱',
    interval: '間隔（秒）',
    apply: '套用',
    idle: '閒置',
    paused: '已暫停',
    watching: (frames, notes) => `監看中 · ${frames} 張畫面 · ${notes} 則筆記`
  },
  title: 'Hermes Orbit',
  shortcuts: '快速鍵',
  openShortcut: '開啟 Orbit / 指點聊天',
  stopShortcut: '停止 Orbit',
  alwaysOn: 'Orbit 持續顯示',
  autoListen: '在 Orbit 中自動聆聽',
  listen: '聆聽',
  listening: '正在聆聽',
  ambientIgnored: '已略過背景對話',
  liveCheck: '即時檢查',
  restartApp: '重新啟動應用程式',
  liveVerified: '已驗證',
  liveNotVerified: '未驗證',
  speedVoice: '速度與語音',
  voiceSpeed: '語音 / 模型速度',
  ultrafast: '極速',
  replyMode: '回覆模式',
  replyModes: {
    auto: '自動',
    'text-only': '僅文字',
    'speech-and-text': '語音和文字'
  },
  micSensitivity: '麥克風靈敏度',
  sensitivities: {
    standard: '標準',
    whisper: '耳語'
  },
  thisDevice: '此裝置',
  thisMac: '這部 Mac',
  grantPermission: '授權',
  permissionGuide: {
    appEntryLabel: '系統清單中的應用程式名稱',
    openSystemSettings: '打開系統設定',
    revealInFinder: '在 Finder 中顯示',
    revealApp: '顯示應用程式位置',
    done: '完成',
    stepMacOpen: '點擊「打開系統設定」進入隱私權與安全性。',
    stepMacToggle: '開啟 {app} 右側的開關。',
    stepMacDrag: '找不到項目？將上方的應用程式圖示拖入隱私權清單，或在 Finder 中顯示 {app} 並按 + 加入。',
    stepMacScreenRestart: '若 macOS 提示，請重新啟動一次 {app} 以永久套用。',
    stepWinOpen: '打開 Windows 隱私權設定。',
    stepWinToggle: '允許桌面應用程式存取 {app} 所需權限。',
    stepLinuxGrant: '出現提示時允許 {app} 的桌面入口網站或 PipeWire 權限。',
    stepReturn: '返回此視窗，狀態會自動更新。'
  },
  screen: '螢幕錄製',
  accessibility: '輔助使用',
  microphone: '麥克風',
  permissionStatus: {
    granted: '已授權',
    denied: '未授權',
    restricted: '受限制',
    'not-determined': '未要求',
    unknown: '未知'
  }
}
