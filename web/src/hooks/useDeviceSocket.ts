import { useEffect, useRef } from 'react'

import { normalizeDevices } from '../api'
import type { Device } from '../types'
import type { RefreshResult } from './useAuth'

export const useDeviceSocket = (
  token: string,
  wsBase: string,
  refreshSession: () => Promise<RefreshResult>,
  logoutUser: () => Promise<void>,
  setDevices: (devices: Device[]) => void,
) => {
  // 토큰 갱신으로 effect 가 재시작돼도 유지되는 연속 갱신 횟수. 연결 성공 시에만 초기화한다.
  const refreshCountRef = useRef(0)

  useEffect(() => {
    if (!token) {
      refreshCountRef.current = 0
      return
    }

    let socket: WebSocket | null = null
    let reconnectTimer: number | null = null
    let cancelled = false
    let attempt = refreshCountRef.current
    let quickFailCount = 0
    let connectStartedAt = 0
    let watchdogTimer: number | null = null

    // 서버는 10초마다 브로드캐스트하므로, 이 시간 동안 메시지가 없으면 반쯤 죽은 연결로 보고 닫는다. onclose 를 기다리지 않고 바로 재연결한다.
    const SILENCE_LIMIT_MS = 30000
    const BASE_BACKOFF_MS = 1500
    const MAX_BACKOFF_MS = 30000
    // 연결 시도 직후(1초 이내) 닫히는 패턴이 반복되면 핸드셰이크 인증 실패(401)로 간주한다.
    const QUICK_FAIL_MS = 1000

    const backoffDelay = () => {
      const cap = Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS)
      return cap / 2 + Math.random() * (cap / 2)
    }

    const scheduleReconnect = () => {
      const delay = backoffDelay()
      attempt += 1
      reconnectTimer = window.setTimeout(connect, delay)
    }

    const clearWatchdog = () => {
      if (watchdogTimer) window.clearTimeout(watchdogTimer)
      watchdogTimer = null
    }

    const connect = () => {
      connectStartedAt = Date.now()
      // 토큰을 서브프로토콜로 전달해 URL/히스토리/프록시 로그 노출을 차단한다.
      const current = new WebSocket(wsBase, [token])
      socket = current

      const armWatchdog = () => {
        clearWatchdog()
        watchdogTimer = window.setTimeout(() => {
          watchdogTimer = null
          if (cancelled) return
          current.onopen = null
          current.onmessage = null
          current.onclose = null
          current.onerror = null
          current.close()
          scheduleReconnect()
        }, SILENCE_LIMIT_MS)
      }

      current.onopen = () => {
        attempt = 0
        quickFailCount = 0
        refreshCountRef.current = 0
        armWatchdog()
      }

      current.onmessage = (event) => {
        armWatchdog()
        try {
          const payload = JSON.parse(event.data)
          if (payload.type === 'devices-updated' && Array.isArray(payload.devices)) {
            setDevices(normalizeDevices(payload.devices))
          }
        } catch {
          // Ignore malformed WS payloads while the connection is reconnecting.
        }
      }

      current.onclose = async () => {
        clearWatchdog()
        if (cancelled) return

        quickFailCount = Date.now() - connectStartedAt < QUICK_FAIL_MS ? quickFailCount + 1 : 0

        if (quickFailCount >= 2) {
          refreshCountRef.current += 1
          const result = await refreshSession()
          if (cancelled) return

          if (result.status === 'auth-failed') {
            await logoutUser()
            // token 상태 변화(로그아웃)가 이 effect 를 재실행시키므로 여기서는 재연결을 예약하지 않는다.
            return
          }

          if (result.status === 'network-error') {
            // 토큰과 무관한 장애이므로 세션을 유지하고 백오프로 계속 재시도한다.
            scheduleReconnect()
            return
          }

          // 토큰이 바뀌면 상태 변화가 이 effect 를 재실행시키므로 여기서는 예약하지 않는다.
          // 토큰 문자열이 동일하면 재실행되지 않으므로 직접 재연결한다.
          if (result.token === token) scheduleReconnect()
          return
        }

        scheduleReconnect()
      }
    }

    // 갱신 직후 재시작이면 즉시 연결하지 않고 누적 백오프 후 연결한다.
    if (attempt > 0) scheduleReconnect()
    else connect()
    return () => {
      cancelled = true
      clearWatchdog()
      if (socket) socket.close()
      if (reconnectTimer) window.clearTimeout(reconnectTimer)
    }
  }, [token, wsBase])
}
