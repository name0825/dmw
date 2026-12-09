import { normalizeUsage } from './utils/validation.js'

export const METRIC_KEYS = [
  'cpu_usage',
  'memory_usage',
  'disk_usage',
  'cpu_temp',
  'memory_temp',
  'disk_temp',
  'cpu_clock',
  'memory_clock',
  'fan_speed',
] as const

export type MetricKey = (typeof METRIC_KEYS)[number]

export type DiskMetric = { name: string; kind?: 'physical' | 'filesystem'; sizeBytes?: number; usage?: number; tempC?: number }

export type ExtraMetrics = {
  cpuTemp?: number
  memoryTemp?: number
  cpuClock?: number
  memoryClock?: number
  disks?: DiskMetric[]
  fanRpms?: number[]
}

export type HeartbeatMetrics = ExtraMetrics & {
  cpuUsage?: number
  memoryUsage?: number
  diskUsage?: number
}

const MAX_DISKS = 32
const MAX_DISK_NAME_LENGTH = 64
const MAX_FANS = 8
const MAX_FAN_RPM = 20000

const isMetricKey = (value: unknown): value is MetricKey =>
  typeof value === 'string' && (METRIC_KEYS as readonly string[]).includes(value)

export const parseMetricSelection = (raw: string | null | undefined): MetricKey[] => {
  if (raw === null || raw === undefined) return [...METRIC_KEYS]
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return [...METRIC_KEYS]
    return METRIC_KEYS.filter((key) => parsed.includes(key))
  } catch {
    return [...METRIC_KEYS]
  }
}

export const validateMetricSelection = (input: unknown): MetricKey[] | null => {
  if (!Array.isArray(input)) return null
  if (!input.every(isMetricKey)) return null
  return METRIC_KEYS.filter((key) => input.includes(key))
}

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

const sanitizeTemp = (value: unknown): number | undefined => {
  const n = finiteNumber(value)
  return n !== undefined && n >= -50 && n <= 150 ? n : undefined
}

const sanitizeClock = (value: unknown): number | undefined => {
  const n = finiteNumber(value)
  return n !== undefined && n > 0 && n <= 20000 ? n : undefined
}

const sanitizeFanRpms = (value: unknown): number[] | undefined => {
  if (!Array.isArray(value)) return undefined
  const rpms: number[] = []
  for (const item of value.slice(0, MAX_FANS)) {
    const n = finiteNumber(item)
    if (n !== undefined && n >= 0 && n <= MAX_FAN_RPM) rpms.push(Math.round(n))
  }
  return rpms.length > 0 || value.length === 0 ? rpms : undefined
}

const sanitizeDisks = (value: unknown): DiskMetric[] | undefined => {
  if (!Array.isArray(value)) return undefined
  const disks: DiskMetric[] = []
  let physicalCount = 0
  let volumeCount = 0
  for (const item of value.slice(0, MAX_DISKS * 2)) {
    if (!item || typeof item !== 'object') continue
    const { name: rawName, kind, sizeBytes, usage: rawUsage, tempC: rawTemp } = item as Record<string, unknown>
    if (typeof rawName !== 'string') continue
    const name = rawName.trim()
    if (name.length < 1 || name.length > MAX_DISK_NAME_LENGTH) continue
    const disk: DiskMetric = { name }
    if (kind === 'physical' || kind === 'filesystem') disk.kind = kind
    if (disk.kind === 'physical' && typeof sizeBytes === 'number' && Number.isSafeInteger(sizeBytes) && sizeBytes > 0) disk.sizeBytes = sizeBytes
    const usage = normalizeUsage(rawUsage)
    if (usage !== null && disk.kind !== 'physical') disk.usage = usage
    const tempC = sanitizeTemp(rawTemp)
    if (tempC !== undefined) disk.tempC = tempC
    if (disk.kind !== 'physical' && disk.usage === undefined && disk.tempC === undefined) continue
    if (disk.kind === 'physical') {
      if (physicalCount >= MAX_DISKS) continue
      physicalCount++
    } else {
      if (volumeCount >= MAX_DISKS) continue
      volumeCount++
    }
    disks.push(disk)
  }
  return disks
}

export const sanitizeExtraMetrics = (body: any): ExtraMetrics => {
  const source = (body || {}) as Record<string, unknown>
  const result: ExtraMetrics = {}
  const cpuTemp = sanitizeTemp(source.cpuTempC)
  if (cpuTemp !== undefined) result.cpuTemp = cpuTemp
  const memoryTemp = sanitizeTemp(source.memoryTempC)
  if (memoryTemp !== undefined) result.memoryTemp = memoryTemp
  const cpuClock = sanitizeClock(source.cpuClockMhz)
  if (cpuClock !== undefined) result.cpuClock = cpuClock
  const memoryClock = sanitizeClock(source.memoryClockMhz)
  if (memoryClock !== undefined) result.memoryClock = memoryClock
  const disks = sanitizeDisks(source.disks)
  if (disks && disks.length > 0) result.disks = disks
  else if (Array.isArray(source.disks) && source.disks.length === 0) result.disks = []
  const fanRpms = sanitizeFanRpms(source.fanRpms)
  if (fanRpms !== undefined) result.fanRpms = fanRpms
  return result
}

export const applySelection = <T extends HeartbeatMetrics>(metrics: T, selection: MetricKey[]): T => {
  const selected = new Set<MetricKey>(selection)
  const result: HeartbeatMetrics = { ...metrics }
  if (!selected.has('cpu_usage')) delete result.cpuUsage
  if (!selected.has('memory_usage')) delete result.memoryUsage
  if (!selected.has('disk_usage')) delete result.diskUsage
  if (!selected.has('cpu_temp')) delete result.cpuTemp
  if (!selected.has('memory_temp')) delete result.memoryTemp
  if (!selected.has('cpu_clock')) delete result.cpuClock
  if (!selected.has('memory_clock')) delete result.memoryClock
  if (!selected.has('fan_speed')) delete result.fanRpms
  if (result.disks?.length === 0) {
    if (!selected.has('disk_usage') && !selected.has('disk_temp')) delete result.disks
  } else if (result.disks) {
    const keepUsage = selected.has('disk_usage')
    const keepTemp = selected.has('disk_temp')
    const disks = result.disks
      .map((disk) => {
        const next: DiskMetric = { name: disk.name }
        if (disk.kind) next.kind = disk.kind
        if (disk.sizeBytes !== undefined) next.sizeBytes = disk.sizeBytes
        if (keepUsage && disk.usage !== undefined) next.usage = disk.usage
        if (keepTemp && disk.tempC !== undefined) next.tempC = disk.tempC
        return next
      })
      .filter((disk) => disk.usage !== undefined || disk.tempC !== undefined || (disk.kind === 'physical' && (keepUsage || keepTemp)))
    if (disks.length > 0) result.disks = disks
    else delete result.disks
  }
  return result as T
}

export const serializeDeviceRow = <T extends Record<string, any>>(row: T) => {
  const { disks_json: disksJson, fans_json: fansJson, metric_selection: selectionRaw, ...rest } = row
  let disks: DiskMetric[] | null = null
  if (typeof disksJson === 'string') {
    try {
      const parsed: unknown = JSON.parse(disksJson)
      if (Array.isArray(parsed)) disks = parsed as DiskMetric[]
    } catch {
      disks = null
    }
  }
  let fans: number[] | null = null
  if (typeof fansJson === 'string') {
    try {
      const parsed: unknown = JSON.parse(fansJson)
      if (Array.isArray(parsed)) fans = parsed as number[]
    } catch {
      fans = null
    }
  }
  return {
    ...rest,
    metric_selection: parseMetricSelection(selectionRaw),
    disks,
    fans,
  }
}
