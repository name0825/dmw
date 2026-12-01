import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'

import * as sqlite from 'sqlite'
import sqlite3 from 'sqlite3'

import { DB_PATH } from '../config.js'
import { initDb } from './schema.js'
import { ensureAdmin } from './auth.js'

let pool: any = null
let rawDb: any = null

// 트랜잭션 직렬화용 프라미스 체인 뮤텍스. withTransaction 참고.
let txChain: Promise<void> = Promise.resolve()

// 트랜잭션 콜백 안(비동기 하위 호출 포함)에서만 true. 이 안의 쿼리는 체인을 기다리면 자기 자신을 기다리는 교착이 된다.
const txContext = new AsyncLocalStorage<boolean>()

const GUARDED_METHODS = new Set(['run', 'get', 'all', 'exec', 'each'])

/**
 * 단일 커넥션을 공유하는 트랜잭션 밖 쿼리가 열린 트랜잭션에 끼어들지 못하게 하는 프록시.
 * 트랜잭션 콜백 밖에서 호출된 쿼리는 현재까지 대기 중인 트랜잭션이 모두 끝난 뒤 실행된다.
 */
const guardedDb = (db: any): any =>
  new Proxy(db, {
    get(target, prop) {
      const value = target[prop]
      if (typeof value !== 'function') return value
      if (typeof prop !== 'string' || !GUARDED_METHODS.has(prop)) return value.bind(target)
      return (...args: any[]) =>
        txContext.getStore() ? value.apply(target, args) : txChain.then(() => value.apply(target, args))
    },
  })

/**
 * SQLite DB 풀을 생성하고 초기화함.
 * 서버 시작 시 한 번만 호출되며, 이후 재사용됨.
 */
export const initPool = async (): Promise<any> => {
  if (pool) return pool

  // sqlite@5 의 driver 는 문자열이 아니라 생성자를 받는다. 문자열을 넘기면
  // "driver is not a constructor" 로 부팅 자체가 실패한다.
  // DB 파일이 처음 만들어질 때 상위 디렉터리가 없으면 SQLITE_CANTOPEN 이 나므로 먼저 만든다.
  await mkdir(path.dirname(DB_PATH), { recursive: true })
  const db = await sqlite.open({
    filename: DB_PATH,
    driver: sqlite3.Database,
  }) as any
  await db.run('PRAGMA foreign_keys = ON')
  await initDb(db)
  rawDb = db
  try {
    await ensureAdmin(db)
  } catch (error) {
    rawDb = null
    await db.close()
    throw error
  }
  pool = guardedDb(db)

  return pool
}

/**
 * DB 연결을 반환함. 기존 call site 의 `import { db } from './db.js'`는 이 함수를 호출하여 연결을 얻음.
 */
export const getDb = (): any => {
  if (!pool) throw new Error('DB pool not initialized')
  return pool
}

/**
 * DB 연결을 안전하게 종료함. 서버 종료 시 호출됨.
 */
export const closePool = async (): Promise<void> => {
  const db = rawDb
  pool = null
  rawDb = null
  if (db) {
    await db.close()
  }
}

/**
 * 단일 트랜잭션을 실제로 실행한다. 잠금 처리는 `withTransaction` 이 담당한다.
 */
const runTransaction = async <T>(fn: (db: any) => Promise<T>): Promise<T> => {
  const db = rawDb
  if (!db) throw new Error('DB pool not initialized')
  await db.exec('BEGIN')
  try {
    const result = await fn(db)
    await db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      await db.exec('ROLLBACK')
    } catch (rollbackError) {
      // 롤백까지 실패하면 커넥션이 중단된 트랜잭션 상태에 갇힐 수 있다.
      // 복구는 시도하지 않고 흔적만 남긴다.
      console.error('Failed to roll back transaction:', rollbackError)
    }
    throw error
  }
}

/**
 * BEGIN → fn → COMMIT (예외 시 ROLLBACK 후 재던지기) 을 수행한다.
 * `pool` 은 이름과 달리 단일 커넥션이므로 트랜잭션이 겹치면
 * "cannot start a transaction within a transaction" 이 나거나
 * 한쪽 ROLLBACK 이 다른 쪽의 미커밋 쓰기를 날린다. 그래서 프라미스 체인으로
 * 트랜잭션을 한 번에 하나씩만 실행되도록 직렬화한다.
 *
 * 트랜잭션 밖에서 `getDb()` 로 얻은 커넥션의 쿼리는 열려 있는 트랜잭션이 끝날 때까지 대기한다
 * (`guardedDb` 참고). 그래서 단독 쓰기가 남의 트랜잭션에 끼어들었다가 함께 롤백되는 일이 없다.
 */
export const withTransaction = async <T>(fn: (db: any) => Promise<T>): Promise<T> => {
  const result = txChain.then(() => txContext.run(true, () => runTransaction(fn)))
  // 앞 작업의 실패가 대기 중인 다음 작업까지 죽이지 않도록 체인에서는 결과를 삼킨다.
  // (성공/실패 어느 쪽이든 잠금이 반드시 풀린다)
  txChain = result.then(() => undefined, () => undefined)
  return result
}
