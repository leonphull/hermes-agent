import type { BundledLocale } from './types'

const labels = {
  en: ['Orbit is running', 'Ready', 'Listening', 'Working', 'Pick a screen target'],
  de: ['Orbit läuft', 'Bereit', 'Hört zu', 'Arbeitet', 'Bereich auf dem Bildschirm wählen'],
  es: ['Orbit está en marcha', 'Listo', 'Escuchando', 'Trabajando', 'Seleccionar un objetivo en pantalla'],
  fr: ['Orbit est actif', 'Prêt', 'En écoute', 'En cours', 'Sélectionner une cible à l’écran'],
  ja: ['Orbit は実行中です', '準備完了', '聞き取り中', '作業中', '画面上の対象を選択'],
  ru: ['Orbit работает', 'Готово', 'Слушает', 'Работает', 'Выбрать цель на экране'],
  ar: ['Orbit قيد التشغيل', 'جاهز', 'يستمع', 'يعمل', 'اختر هدفًا على الشاشة'],
  zh: ['Orbit 正在运行', '就绪', '正在聆听', '正在处理', '选择屏幕目标'],
  'zh-hant': ['Orbit 正在執行', '就緒', '正在聆聽', '正在處理', '選擇螢幕目標']
} satisfies Record<BundledLocale, [string, string, string, string, string]>

export function orbitTranslations(locale: BundledLocale) {
  const [active, ready, listening, working, pick] = labels[locale]
  return { sidebarLaunch: { label: 'Hermes Orbit', active }, minimalHud: { ready, listening, working, pick } }
}
