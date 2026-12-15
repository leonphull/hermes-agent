type VadDecision = 'silent' | 'hold' | 'voice'

export interface OrbitVadFrame {
  analyser: Pick<AnalyserNode, 'fftSize' | 'frequencyBinCount' | 'getByteFrequencyData'>
  sampleRate: number
  timeMs: number
  sensitivity: number
  suppressed: boolean
  heard?: boolean
  /** A future PCM-based engine can use the same capture graph without re-opening the mic. */
  readPcm?: (target: Float32Array<ArrayBuffer>) => void
}

export interface OrbitVadEngine {
  classify(frame: OrbitVadFrame): VadDecision
}

const MIN_DB = -95
const MAX_DB = -15
const MIN_SPEECH_POWER = 0.0000012
const ONSET_MS = 90
const MAX_FRAME_GAP_MS = 90
const binPower = Float64Array.from({ length: 256 }, (_, value) =>
  value ? 10 ** ((MIN_DB + ((MAX_DB - MIN_DB) * value) / 255) / 10) : 0
)

export function configureOrbitAnalyser(analyser: AnalyserNode): void {
  analyser.fftSize = 1024
  analyser.minDecibels = MIN_DB
  analyser.maxDecibels = MAX_DB
  analyser.smoothingTimeConstant = 0
}

function bandPower(spectrum: Uint8Array, low: number, high: number): number {
  let sum = 0
  for (let bin = low; bin < Math.min(high, spectrum.length); bin++) {
    sum += binPower[spectrum[bin]]
  }
  return sum
}

export function createOrbitSpectralVad(): OrbitVadEngine {
  let noise = MIN_SPEECH_POWER
  let candidate: number | undefined
  let last = -Infinity
  let bins = new Uint8Array(0)

  return {
    classify({ analyser, sampleRate, timeMs, sensitivity, suppressed, heard = false }) {
      if (bins.length !== analyser.frequencyBinCount) {
        bins = new Uint8Array(analyser.frequencyBinCount)
      }
      analyser.getByteFrequencyData(bins)
      const hzPerBin = sampleRate / analyser.fftSize
      // Sub-vocal fan/AC hum lives below 110 Hz; male & female voice fundamentals+formants span 115-3400 Hz.
      const lowHum = bandPower(bins, 0, Math.ceil(110 / hzPerBin))
      const formants = bandPower(bins, Math.ceil(280 / hzPerBin), 1 + Math.floor(3400 / hzPerBin))
      const voice = bandPower(bins, Math.ceil(115 / hzPerBin), 1 + Math.floor(3400 / hzPerBin))
      const clicks = bandPower(bins, 1 + Math.floor(4000 / hzPerBin), bins.length)
      const threshold = Math.max(MIN_SPEECH_POWER, noise * 2.2) * sensitivity
      const voiced = formants > threshold && voice > lowHum * 1.15 && voice > clicks * 1.1
      if (!voiced) {
        const target = Math.min(formants, noise * 3)
        noise += (target - noise) * (target < noise ? 0.1 : 0.02)
      }
      if (timeMs - last > MAX_FRAME_GAP_MS || timeMs < last) {
        candidate = undefined
      }
      last = timeMs
      if (!voiced || suppressed) {
        candidate = undefined
        return 'silent'
      }
      if (heard) {
        return 'voice'
      }
      candidate ??= timeMs
      return timeMs - candidate >= ONSET_MS ? 'voice' : 'hold'
    }
  }
}
