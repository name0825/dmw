import os from 'node:os'
import dgram from 'node:dgram'
import { execFileSync } from 'node:child_process'

const NULL_MAC = '00:00:00:00:00:00'
const MACOS_MASKED_MAC = '02:00:00:00:00:00'

const readMacFromNetworksetup = (name) => {
  try {
    const output = execFileSync('/usr/sbin/networksetup', ['-getmacaddress', name], { encoding: 'utf8', timeout: 5000 })
    const match = output.match(/Ethernet Address:\s*([0-9a-f]{2}(?::[0-9a-f]{2}){5})/i)
    return match ? match[1].toLowerCase() : null
  } catch {
    return null
  }
}

const resolveMac = (name, mac) => {
  if (process.platform === 'darwin' && mac === MACOS_MASKED_MAC) return readMacFromNetworksetup(name)
  return mac
}

const VIRTUAL_ADAPTER = /vethernet|virtualbox|vmware|docker|^br-|veth|utun|^tun|^tap|tailscale|zerotier|wsl/i

// UDP connect는 패킷을 보내지 않고 OS 라우팅이 고른 로컬 주소만 정한다.
const udpLocalAddress = (serverUrl) => new Promise((resolve) => {
  let socket
  const done = (address) => {
    try { socket?.close() } catch {}
    resolve(address)
  }
  try {
    const url = new URL(serverUrl)
    socket = dgram.createSocket('udp4')
    socket.once('error', () => done(null))
    socket.connect(Number(url.port) || (url.protocol === 'https:' ? 443 : 80), url.hostname, (error) => done(error ? null : socket.address().address))
  } catch {
    done(null)
  }
})

// Prefers the IPv4 interface that routes to the server, else the first real one with virtual adapters last.
export const getSelfNetworkInfo = async (serverUrl, { interfaces = os.networkInterfaces(), localAddressFor = udpLocalAddress } = {}) => {
  const localAddress = await localAddressFor(serverUrl)
  const rank = ([name, info]) => info.address === localAddress ? 0 : VIRTUAL_ADAPTER.test(name) ? 2 : 1
  const candidates = Object.entries(interfaces)
    .flatMap(([name, infos]) => (infos || []).map((info) => [name, info]))
    .filter(([, info]) => info.family === 'IPv4' && !info.internal && info.mac && info.mac !== NULL_MAC)
    .sort((a, b) => rank(a) - rank(b))

  for (const [name, info] of candidates) {
    const mac = resolveMac(name, info.mac)
    if (!mac || mac === NULL_MAC || mac === MACOS_MASKED_MAC) continue
    // 멀티홈 환경(VPN·가상 어댑터 등)에서는 엉뚱한 인터페이스가 선택될 수 있으므로,
    // 페어링 전에 어떤 인터페이스를 골랐는지 남긴다.
    console.log(`네트워크 인터페이스 선택: ${name} (MAC: ${mac}, IP: ${info.address})`)
    return { macAddress: mac, ipAddress: info.address }
  }

  return null
}
