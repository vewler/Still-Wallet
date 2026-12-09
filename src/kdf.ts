/** Argon2id for the vault password, in a worker so the lock screen keeps moving while it runs. */

type Reply = { id: number; key?: Uint8Array<ArrayBuffer>; error?: string }

let ids = 0

function inWorker(password: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, m: number, t: number) {
  return new Promise<Uint8Array<ArrayBuffer>>((done, fail) => {
    const worker = new Worker(new URL('./kdf.worker.ts', import.meta.url), { type: 'module' })
    const id = ++ids
    const stop = () => worker.terminate()
    worker.onmessage = ({ data }: MessageEvent<Reply>) => {
      if (data.id !== id) return
      stop()
      if (data.key) done(data.key)
      else fail(new Error(data.error ?? 'The password could not be checked.'))
    }
    // Browsers without module workers do the work on the page instead.
    worker.onerror = () => { stop(); fail(new Unavailable()) }
    // A copy goes to the worker, which wipes it. The caller's bytes are wiped below.
    worker.postMessage({ id, password, salt, m, t })
  })
}

class Unavailable extends Error {}

/** 32 key bytes from the password. Wipes `password`. */
export async function argon2Key(password: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, m: number, t: number): Promise<Uint8Array<ArrayBuffer>> {
  try {
    if (typeof Worker !== 'undefined') {
      try { return await inWorker(password, salt, m, t) } catch (problem) {
        if (!(problem instanceof Unavailable)) throw problem
      }
    }
    const { argon2id } = await import('@noble/hashes/argon2.js')
    return new Uint8Array(argon2id(password, salt, { m, t, p: 1, dkLen: 32 }))
  } finally {
    password.fill(0)
  }
}

/** Loads the copy of Argon2id that runs on the page, so it's there when the worker file can't be fetched any more. */
export async function warm() {
  await import('@noble/hashes/argon2.js')
}
