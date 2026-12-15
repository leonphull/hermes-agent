type VadDecision = 'silent' | 'hold' | 'voice'

export interface OrbitVadFrame {
  analyser: Pick<AnalyserNode, 'fftSize' | 'frequencyBinCount' | 'getByteFrequencyData'>
  sampleRate: number
  timeMs: number
  sensitivity: number
  suppressed: boolean
  /** A future PCM-based engine can use the same capture graph without re-opening the mic. */
  readPcm?: (target: Float32Array<ArrayBuffer>) => void
}

export interface OrbitVadEngine {
  classify(frame: OrbitVadFrame): VadDecision
}

const MIN_DB = -95
const MAX_DB = -15
const MIN_SPEECH_POWER = 0.000002
const ONSET_MS = 150
const MAX_FRAME_GAP_MS = 80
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
    classify({ analyser, sampleRate, timeMs, sensitivity, suppressed }) {
      if (bins.length !== analyser.frequencyBinCount) {
        bins = new Uint8Array(analyser.frequencyBinCount)
      }
      analyser.getByteFrequencyData(bins)
      const hzPerBin = sampleRate / analyser.fftSize
      const speech = bandPower(bins, Math.ceil(300 / hzPerBin), 1 + Math.floor(3400 / hzPerBin))
      const rumble = bandPower(bins, 0, Math.ceil(250 / hzPerBin))
      const clicks = bandPower(bins, 1 + Math.floor(4000 / hzPerBin), bins.length)
      const threshold = Math.max(MIN_SPEECH_POWER, noise * 2.5) * sensitivity
      const voiced = speech > threshold && speech > (rumble + clicks) * 1.4
      if (!voiced) {
        // Fast release, slow rise. Cap rejected transients so a loud clack cannot deafen the next take.
        const target = Math.min(speech, noise * 3)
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
      candidate ??= timeMs
      return timeMs - candidate >= ONSET_MS ? 'voice' : 'hold'
    }
  }
}
