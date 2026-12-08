import { argon2id } from '@noble/hashes/argon2.js'

// The vault password's Argon2id run takes about a second and 64 MiB. Here it doesn't hold up taps or animations.
self.onmessage = ({ data }: MessageEvent<{ id: number; password: Uint8Array<ArrayBuffer>; salt: Uint8Array<ArrayBuffer>; m: number; t: number }>) => {
  try {
    const key = new Uint8Array(argon2id(data.password, data.salt, { m: data.m, t: data.t, p: 1, dkLen: 32 }))
    postMessage({ id: data.id, key })
    key.fill(0)
  } catch {
    postMessage({ id: data.id, error: 'The password could not be checked.' })
  } finally {
    data.password.fill(0)
  }
}
