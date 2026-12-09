import { HDKey } from '@scure/bip32'
import { NETWORK, p2wpkh } from '@scure/btc-signer'
import { hexToBytes, isAddressEqual, serializeTransaction, type Hex } from 'viem'
import { getTypesForEIP712Domain, hashDomain, hashStruct } from 'viem'
import type { Driver } from './driver'
import { hardwarePaths, type Hardware } from './hardware'
import { ethereumAddress, ethereumSign, ethereumSignMessage, ethereumSignTyped, messages, needApp, path, solanaAddress, solanaSign, withLedger, type Send } from './ledger'
import { bitcoinAddress, bitcoinFingerprint, bitcoinSign, bitcoinXpub } from './ledgerBitcoin'

/** Ledger: one app per coin, opened by the user on the device. Every call checks the right app is open first. */

const unavailable = () => new Error('This wallet has no address on that network.')

async function withEthereum<T>(hardware: Hardware, task: (send: Send, parts: number[]) => Promise<T>, show = false) {
  const address = hardware.ethereum as Hex | undefined
  if (!address) throw unavailable()
  const parts = path(hardwarePaths.ethereum(hardware.account))
  return withLedger(async (send) => {
    await needApp(send, 'Ethereum')
    if (!isAddressEqual(await ethereumAddress(send, parts, show), address)) throw new Error(messages.other)
    return task(send, parts)
  })
}

async function withSolana<T>(hardware: Hardware, task: (send: Send, parts: number[]) => Promise<T>, show = false) {
  const address = hardware.solana
  if (!address) throw unavailable()
  const parts = path(hardwarePaths.solana(hardware.account, 'ledger'))
  return withLedger(async (send) => {
    await needApp(send, 'Solana')
    if (await solanaAddress(send, parts, show) !== address) throw new Error(messages.other)
    return task(send, parts)
  })
}

/** Bytes a number takes at the end of an RLP list. */
const rlpSize = (value: number) => value < 0x80 ? 1 : 1 + Math.ceil(value.toString(16).length / 2)

export const ledger: Driver = {
  async read(coin, account) {
    if (coin === 'ethereum') {
      return { ethereum: await withLedger(async (send) => { await needApp(send, 'Ethereum'); return ethereumAddress(send, path(hardwarePaths.ethereum(account))) }) }
    }
    if (coin === 'solana') {
      return { solana: await withLedger(async (send) => { await needApp(send, 'Solana'); return solanaAddress(send, path(hardwarePaths.solana(account, 'ledger'))) }) }
    }
    return withLedger(async (send) => {
      await needApp(send, 'Bitcoin')
      const origin = hardwarePaths.bitcoin(account)
      const fingerprint = await bitcoinFingerprint(send)
      const xpub = await bitcoinXpub(send, path(`m/${origin}`))
      const key = HDKey.fromExtendedKey(xpub).deriveChild(0).deriveChild(0).publicKey
      const address = key && p2wpkh(key, NETWORK).address
      // The device makes the same first address from that key, or something is off with what it sent.
      if (!address || await bitcoinAddress(send, { fingerprint, origin, xpub }, 0, 0) !== address) throw new Error(messages.bad)
      return { bitcoin: { xpub, fingerprint, address } }
    })
  },

  async show(hardware, coin) {
    if (coin === 'ethereum') return withEthereum(hardware, async () => {}, true)
    if (coin === 'solana') return withSolana(hardware, async () => {}, true)
    const saved = hardware.bitcoin
    if (!saved) throw unavailable()
    return withLedger(async (send) => {
      await needApp(send, 'Bitcoin')
      if (await bitcoinFingerprint(send) !== saved.fingerprint) throw new Error(messages.other)
      const shown = await bitcoinAddress(send, { fingerprint: saved.fingerprint, origin: hardwarePaths.bitcoin(hardware.account), xpub: saved.xpub }, 0, 0, true)
      if (shown !== saved.address) throw new Error(messages.other)
    })
  },

  evmTransaction(hardware, transaction) {
    const legacy = transaction.type === 'legacy'
    const unsigned = serializeTransaction(transaction)
    // An older style transaction ends in the chain id and two empty values.
    const tail = legacy && transaction.chainId ? rlpSize(transaction.chainId) + 2 : 0
    return withEthereum(hardware, (send, parts) => ethereumSign(send, parts, hexToBytes(unsigned), tail))
  },

  evmMessage(hardware, bytes) {
    return withEthereum(hardware, (send, parts) => ethereumSignMessage(send, parts, bytes))
  },

  /** The device shows the two hashes of the typed data and wants blind signing on. */
  evmTyped(hardware, typed) {
    const types = { ...typed.types, EIP712Domain: getTypesForEIP712Domain({ domain: typed.domain }) }
    const domainHash = hexToBytes(hashDomain({ domain: typed.domain, types } as never))
    const messageHash = hexToBytes(hashStruct({ data: typed.message, primaryType: typed.primaryType, types } as never))
    return withEthereum(hardware, (send, parts) => ethereumSignTyped(send, parts, domainHash, messageHash))
  },

  solana(hardware, message) {
    return withSolana(hardware, (send, parts) => solanaSign(send, parts, message))
  },

  bitcoin(hardware, job) {
    const account = hardware.bitcoin
    if (!account) throw unavailable()
    const origin = hardwarePaths.bitcoin(hardware.account)
    return withLedger(async (send) => {
      await needApp(send, 'Bitcoin')
      if (await bitcoinFingerprint(send) !== account.fingerprint || await bitcoinXpub(send, path(`m/${origin}`)) !== account.xpub) throw new Error(messages.other)
      return bitcoinSign(send, { fingerprint: account.fingerprint, origin, xpub: account.xpub }, job)
    })
  },
}
