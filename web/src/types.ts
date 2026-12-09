type DeviceStatus = 'ONLINE' | 'OFFLINE' | 'NOT_PAIRED' | 'WAKE_TIMEOUT' | string

export type MetricKey =
  | 'cpu_usage'
  | 'memory_usage'
  | 'disk_usage'
  | 'cpu_temp'
  | 'memory_temp'
  | 'disk_temp'
  | 'cpu_clock'
  | 'memory_clock'
  | 'fan_speed'

export type DiskMetric = {
  name: string
  kind?: 'physical' | 'filesystem'
  sizeBytes?: number
  usage?: number
  tempC?: number
}

export type Device = {
  id: number
  name: string
  mac_address: string
  ip_address: string
  status: DeviceStatus
  agent_paired: boolean
  last_seen?: string
  agent_version?: string | null
  ssh_username?: string | null
  ssh_port?: number | null
  ssh_host_key?: string | null
  cpu_usage?: number
  memory_usage?: number
  disk_usage?: number
  metric_selection?: MetricKey[]
  cpu_temp?: number | null
  memory_temp?: number | null
  cpu_clock?: number | null
  memory_clock?: number | null
  disks?: DiskMetric[] | null
  fans?: number[] | null
  update_state?: 'requested' | 'delivered' | 'installing' | 'up_to_date' | 'failed' | 'updated' | null
  update_message?: string | null
  update_state_at?: string | null
}

export type AgentRelease = {
  version: string | null
  publishedAt?: string | null
  error?: string
  checkedAt: string
}

export type DeviceForm = {
  name: string
  mac_address: string
  ip_address: string
}

export type DeviceHistoryEntry = {
  timestamp: string
  cpu_usage: number
  memory_usage: number
  disk_usage: number
}

export type AlertItem = {
  id?: number
  deviceId: number
  deviceName?: string | null
  level: 'info' | 'warning' | 'critical' | string
  message: string
  metric: string
  value: number
  createdAt?: string
}

export type SshRunResult = {
  runId: number
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  truncated: boolean
  durationMs: number
}

export type CommandRun = {
  id: number
  command: string
  exitCode: number | null
  signal: string | null
  truncated: boolean
  error: string | null
  startedAt: string
  finishedAt: string | null
}

export type PairingInfo = {
  code: string
  expiresAt: string
  targetDeviceName?: string
}
