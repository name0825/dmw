import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { getStateDir } from '../credentials.js'
import { normalizeSelect } from './select.js'

const execFileAsync = promisify(execFile)

const MAX_FANS = 8
const MAX_RPM = 20000
const COMPILE_TIMEOUT_MS = 60000
const RUN_TIMEOUT_MS = 5000
const FAILURE_BACKOFF_MS = 60 * 60 * 1000
const MAX_RUN_FAILURES = 3
const MAX_TEMP_KEYS = 64

// AppleSMC is read through IOConnectCallStructMethod selector 2 with the 80-byte
// SMCKeyData struct; data8 selects the command (5 read bytes, 8 key by index, 9 key info).
export const SMC_SOURCE = String.raw`#include <stdio.h>
#include <stdint.h>
#include <string.h>
#include <IOKit/IOKitLib.h>

typedef struct { char major, minor, build, reserved; uint16_t release; } Vers;
typedef struct { uint16_t version, length; uint32_t cpuPLimit, gpuPLimit, memPLimit; } PLimit;
typedef struct { uint32_t dataSize, dataType; char dataAttributes; } KeyInfo;
typedef struct {
  uint32_t key;
  Vers vers;
  PLimit pLimit;
  KeyInfo keyInfo;
  char result, status, data8;
  uint32_t data32;
  uint8_t bytes[32];
} Param;
_Static_assert(sizeof(Param) == 80, "SMCKeyData must be 80 bytes");

static io_connect_t conn;

static uint32_t fourcc(const char *s) {
  return ((uint32_t)(uint8_t)s[0] << 24) | ((uint32_t)(uint8_t)s[1] << 16) | ((uint32_t)(uint8_t)s[2] << 8) | (uint32_t)(uint8_t)s[3];
}

static int call(const Param *in, Param *out) {
  size_t outSize = sizeof(Param);
  memset(out, 0, sizeof(Param));
  return IOConnectCallStructMethod(conn, 2, in, sizeof(Param), out, &outSize) == KERN_SUCCESS && out->result == 0;
}

static int read_key(uint32_t key, uint32_t *type, double *val) {
  Param in, out;
  memset(&in, 0, sizeof(in));
  in.key = key;
  in.data8 = 9;
  if (!call(&in, &out)) return 0;
  uint32_t size = out.keyInfo.dataSize;
  *type = out.keyInfo.dataType;
  memset(&in, 0, sizeof(in));
  in.key = key;
  in.keyInfo.dataSize = size;
  in.data8 = 5;
  if (!call(&in, &out)) return 0;
  const uint8_t *b = out.bytes;
  if (*type == fourcc("flt ") && size == 4) {
    float f;
    memcpy(&f, b, 4);
    *val = f;
  } else if (*type == fourcc("fpe2") && size == 2) {
    *val = ((b[0] << 8) | b[1]) / 4.0;
  } else if (*type == fourcc("sp78") && size == 2) {
    *val = (int16_t)((b[0] << 8) | b[1]) / 256.0;
  } else if (*type == fourcc("ui8 ") && size == 1) {
    *val = b[0];
  } else if (*type == fourcc("ui16") && size == 2) {
    *val = (b[0] << 8) | b[1];
  } else if (*type == fourcc("ui32") && size == 4) {
    *val = ((uint32_t)b[0] << 24) | ((uint32_t)b[1] << 16) | ((uint32_t)b[2] << 8) | (uint32_t)b[3];
  } else {
    return 0;
  }
  return 1;
}

static int temp_ok(double v) { return v >= 10 && v <= 110; }

int main(int argc, char **argv) {
  io_service_t svc = IOServiceGetMatchingService(0, IOServiceMatching("AppleSMC"));
  if (!svc) return 1;
  kern_return_t kr = IOServiceOpen(svc, mach_task_self(), 0, &conn);
  IOObjectRelease(svc);
  if (kr != KERN_SUCCESS) return 1;

  uint32_t t;
  double v;
  if (read_key(fourcc("FNum"), &t, &v) && v >= 0) {
    int n = v > 8 ? 8 : (int)v;
    printf("fans %d\n", n);
    for (int i = 0; i < n; i++) {
      char k[5];
      snprintf(k, sizeof(k), "F%dAc", i);
      if (read_key(fourcc(k), &t, &v)) printf("fan %d %.0f\n", i, v);
    }
  }

  double best = 0;
  int found = 0;
  if (argc > 1) {
    for (int i = 1; i < argc; i++) {
      if (strlen(argv[i]) == 4 && read_key(fourcc(argv[i]), &t, &v) && t == fourcc("flt ") && temp_ok(v) && (!found || v > best)) {
        best = v;
        found = 1;
      }
    }
  } else {
    const char *intel[] = {"TC0P", "TC0D", "TC0E"};
    for (int i = 0; i < 3 && !found; i++) {
      if (read_key(fourcc(intel[i]), &t, &v) && temp_ok(v)) {
        best = v;
        found = 1;
      }
    }
    char keys[320];
    size_t len = 0;
    keys[0] = 0;
    if (!found && read_key(fourcc("#KEY"), &t, &v) && v > 0) {
      uint32_t count = v > 4096 ? 4096 : (uint32_t)v;
      for (uint32_t i = 0; i < count; i++) {
        Param in, out;
        memset(&in, 0, sizeof(in));
        in.data8 = 8;
        in.data32 = i;
        if (!call(&in, &out)) continue;
        uint32_t key = out.key;
        char c0 = (char)(key >> 24), c1 = (char)(key >> 16);
        if (c0 != 'T' || (c1 != 'p' && c1 != 'e')) continue;
        if (read_key(key, &t, &v) && t == fourcc("flt ") && temp_ok(v)) {
          if (!found || v > best) {
            best = v;
            found = 1;
          }
          if (len + 6 <= sizeof(keys)) len += snprintf(keys + len, sizeof(keys) - len, " %c%c%c%c", c0, c1, (char)(key >> 8), (char)key);
        }
      }
    }
    if (len > 0) printf("tempkeys%s\n", keys);
  }
  if (found) printf("cputemp %.1f\n", best);

  IOServiceClose(conn);
  return 0;
}
`

const SOURCE_HASH = crypto.createHash('sha256').update(SMC_SOURCE).digest('hex').slice(0, 12)
const BIN_NAME = `dmw-smc-${SOURCE_HASH}`

// `fans` is omitted when the helper printed no valid `fans` line (measurement failed),
// and is [] only when the machine reports zero fans.
export const parseSmcOutput = (stdout) => {
  const result = {}
  let fanCount
  const rpms = []
  const tempKeys = []
  for (const line of String(stdout).split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (parts[0] === 'fans' && parts.length === 2) {
      const n = Number(parts[1])
      if (Number.isInteger(n) && n >= 0 && n <= MAX_FANS) fanCount = n
    } else if (parts[0] === 'fan' && parts.length === 3) {
      const index = Number(parts[1])
      const rpm = Number(parts[2])
      if (Number.isInteger(index) && index >= 0 && index < MAX_FANS && Number.isFinite(rpm) && rpm >= 0 && rpm <= MAX_RPM) rpms[index] = Math.round(rpm)
    } else if (parts[0] === 'cputemp' && parts.length === 2) {
      const temp = Number(parts[1])
      if (Number.isFinite(temp) && temp >= 10 && temp <= 110) result.cpuTempC = Number(temp.toFixed(1))
    } else if (parts[0] === 'tempkeys' && parts.length > 1) {
      for (const key of parts.slice(1, MAX_TEMP_KEYS + 1)) {
        if (/^T[pe][0-9A-Za-z]{2}$/.test(key)) tempKeys.push(key)
      }
    }
  }
  if (fanCount === 0) result.fans = []
  else if (fanCount > 0 && Array.from({ length: fanCount }, (_, i) => rpms[i]).every((rpm) => rpm !== undefined)) result.fans = rpms.slice(0, fanCount)
  if (tempKeys.length > 0) result.tempKeys = tempKeys
  return result
}

let inflight = null
let failedAt = 0
let runFailures = 0
// Apple Silicon die temps are Tp*/Te* keys; enumerating #KEY is slow, so the key list found once is passed back as args.
let tempKeys = null

export const resetDarwinState = () => {
  inflight = null
  failedAt = 0
  runFailures = 0
  tempKeys = null
}

const removeStale = (binDir) => {
  try {
    for (const name of fs.readdirSync(binDir)) {
      if (name.startsWith('dmw-smc-') && !name.startsWith(BIN_NAME)) fs.rmSync(path.join(binDir, name), { force: true })
    }
  } catch {}
}

const compileHelper = async ({ exec, binDir, now }) => {
  const bin = path.join(binDir, BIN_NAME)
  const tmp = `${bin}.tmp-${process.pid}`
  const src = `${tmp}.c`
  try {
    fs.mkdirSync(binDir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(src, SMC_SOURCE, { mode: 0o600 })
    const { stdout } = await exec('/usr/bin/xcode-select', ['-p'], { timeout: 5000 })
    if (!String(stdout).trim()) throw new Error('Command Line Tools are not installed')
    await exec('/usr/bin/cc', ['-O2', '-o', tmp, src, '-framework', 'IOKit', '-framework', 'CoreFoundation'], { timeout: COMPILE_TIMEOUT_MS })
    fs.renameSync(tmp, bin)
    removeStale(binDir)
    return bin
  } catch {
    failedAt = now()
    return null
  } finally {
    fs.rmSync(tmp, { force: true })
    fs.rmSync(src, { force: true })
  }
}

const ensureHelper = (options) => {
  const bin = path.join(options.binDir, BIN_NAME)
  if (fs.existsSync(bin)) return bin
  if (failedAt && options.now() - failedAt < FAILURE_BACKOFF_MS) return null
  if (!inflight) {
    const p = compileHelper(options).catch(() => null).finally(() => { if (inflight === p) inflight = null })
    inflight = p
  }
  return null
}

const recordRunResult = (ok, bin, now) => {
  if (ok) {
    runFailures = 0
    return
  }
  if (++runFailures < MAX_RUN_FAILURES) return
  runFailures = 0
  fs.rmSync(bin, { force: true })
  failedAt = now()
}

export const collectDarwinSensors = async ({ select, exec = execFileAsync, binDir = path.join(getStateDir(), 'bin'), now = Date.now } = {}) => {
  const sel = normalizeSelect(select)
  if (!sel.has('fan_speed') && !sel.has('cpu_temp')) return {}
  try {
    const bin = ensureHelper({ exec, binDir, now })
    if (!bin) return {}
    let stdout
    try {
      ;({ stdout } = await exec(bin, tempKeys ?? [], { timeout: RUN_TIMEOUT_MS }))
    } catch {
      recordRunResult(false, bin, now)
      return {}
    }
    const parsed = parseSmcOutput(stdout)
    recordRunResult(parsed.fans !== undefined || parsed.cpuTempC !== undefined, bin, now)
    if (tempKeys && parsed.cpuTempC === undefined) tempKeys = null
    else if (!tempKeys && parsed.tempKeys) tempKeys = parsed.tempKeys
    const sensors = {}
    if (sel.has('cpu_temp') && parsed.cpuTempC !== undefined) sensors.cpuTempC = parsed.cpuTempC
    if (sel.has('fan_speed') && parsed.fans !== undefined) sensors.fanRpms = parsed.fans
    return sensors
  } catch {
    return {}
  }
}
