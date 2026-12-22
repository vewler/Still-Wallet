import { getAddress, hexToString, isAddress, isHex, type Hex } from 'viem'
import { base58, base64 } from '@scure/base'
import { getBase64EncodedWireTransaction, getCompiledTransactionMessageDecoder, getTransactionDecoder, partiallySignTransaction, signBytes, type SignatureBytes, type Transaction } from '@solana/kit'
import { formatAmount, networks } from './networks'
import { tokens } from './tokens'
import { evmAccount, solanaKeypair, type Session } from './vault'
import { privateFetch } from './rpc'

type Params = unknown

// Right-to-left overrides and invisible characters can make text read differently from what gets signed.
const hiddenCharacters = /[\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/

/** personal_sign carries hex; show it as text when it is plain text, otherwise as the hex itself. */
export function readableMessage(value: string) {
  if (!isHex(value)) return hiddenCharacters.test(value) ? `0x${Array.from(new TextEncoder().encode(value), (byte) => byte.toString(16).padStart(2, '0')).join('')}` : value
  try {
    const text = hexToString(value)
    // eslint-disable-next-line no-control-regex
    if (!/[\u0000-\u0008\u000e-\u001f�]/.test(text) && !hiddenCharacters.test(text)) return text
  } catch { /* Fall back to hex. */ }
  return value
}

/**
 * A "Sign in with Ethereum" or "Sign in with Solana" message names the site it signs in to at the very start.
 * Returns that site's host, or undefined when the message isn't a sign-in. Takes the message as the app sent it (hex or text),
 * so one that is shown as hex because of hidden characters is still read.
 */
export function signInHost(value: string) {
  let text = value
  if (isHex(value)) try { text = hexToString(value) } catch { return undefined }
  const site = /^(?:[a-z][a-z\d+.-]*:\/\/)?(\S+) wants you to sign in with your [A-Za-z][A-Za-z ]* account:/.exec(text)?.[1]
  if (!site) return undefined
  // The host alone: no name in front of an @, no port.
  try { return new URL(`https://${site}`).hostname.toLowerCase() || undefined } catch { return site.toLowerCase() }
}

export function personalParams(params: Params) {
  const [first, second] = params as [string, string]
  // Some apps swap the order.
  return isAddress(first) && !isAddress(second) ? { message: second, address: first } : { message: first, address: second }
}

export type TypedData = { domain?: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, unknown> }
export function typedParams(params: Params) {
  const [address, raw] = params as [string, string | TypedData]
  const data = (typeof raw === 'string' ? JSON.parse(raw) : raw) as TypedData
  if (!data?.types || !data.primaryType || !data.message) throw new Error('The app sent unreadable signing data.')
  return { address, data }
}

/** Permits let someone move tokens later without another transaction, call them out. */
export function isPermit(data: TypedData) {
  return /permit/i.test(data.primaryType) || Object.keys(data.types).some((name) => /permit/i.test(name))
}

export type PermitGrant = { token: string; spender: string; amount?: bigint; unlimited: boolean; until?: number; once: boolean }

/**
 * What a permit signature hands out: token, spender, how much and until when. Covers EIP-2612 and DAI style permits
 * and Uniswap Permit2 (allowances and one-time transfers, single or batch). Empty when the data isn't one of those.
 */
export function readPermit(data: TypedData): PermitGrant[] {
  const message = data.message as Record<string, unknown>
  const text = (value: unknown) => typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' ? String(value) : ''
  const big = (value: unknown) => { try { return BigInt(text(value)) } catch { return undefined } }
  const time = (value: unknown) => { const seconds = big(value); return seconds === undefined ? undefined : Number(seconds > 10n ** 12n ? 10n ** 12n : seconds) }
  const valid = (value: unknown) => typeof value === 'string' && isAddress(value, { strict: false })
  const spender = text(message.spender)
  if (!valid(spender)) return []
  const type = data.primaryType
  const contract = text(data.domain?.verifyingContract)
  // Permit2: details { token, amount, expiration } (allowance) or permitted { token, amount } (one transfer).
  const details = message.details ?? message.permitted
  if (details && typeof details === 'object') {
    const once = !message.details
    const list = (Array.isArray(details) ? details : [details]) as Record<string, unknown>[]
    return list.filter((entry) => entry && valid(entry.token)).slice(0, 20).map((entry) => {
      const amount = big(entry.amount)
      return {
        token: text(entry.token), spender, amount, once, unlimited: amount !== undefined && amount >= 1n << 159n,
        until: time(once ? message.deadline : entry.expiration),
      }
    })
  }
  if (!/permit/i.test(type) || !valid(contract)) return []
  // DAI style: allowed true means no limit.
  if (typeof message.allowed === 'boolean') return message.allowed ? [{ token: contract, spender, unlimited: true, until: time(message.expiry) || undefined, once: false }] : []
  const amount = big(message.value)
  if (amount === undefined) return []
  return [{ token: contract, spender, amount, unlimited: amount >= 1n << 255n, until: time(message.deadline), once: false }]
}

/** Orders and other signatures that hand out spending or selling rights, by their field names. */
const riskyFields = new Set(['spender', 'operator', 'offer', 'consideration', 'allowed', 'sellamount', 'buyamount', 'selltoken', 'maker', 'taker'])
export function grantsRights(data: TypedData) {
  return Object.entries(data.types).some(([name, fields]) => name !== 'EIP712Domain' && Array.isArray(fields) && fields.some((field) => riskyFields.has(String(field?.name).toLowerCase())))
}

/** A signature for another chain than the one the app is connected on could be used there. */
export function checkTypedChain(data: TypedData, chainId?: number) {
  const signed = data.domain?.chainId
  if (signed === undefined || signed === null || chainId === undefined) return
  if (Number(signed) !== chainId) throw new Error('This signature is for a different network than the one the app is connected on.')
}

export async function signPersonal(session: Session, params: Params) {
  const { message } = personalParams(params)
  if (session.hardware) return (await import('./hw/signer')).signEvmMessage(session, message)
  const account = evmAccount(session.mnemonic, session.account)
  return account.signMessage({ message: isHex(message) ? { raw: message } : message })
}

export async function signTyped(session: Session, params: Params, chainId?: number) {
  const { data } = typedParams(params)
  checkTypedChain(data, chainId)
  const types = { ...data.types }
  delete types.EIP712Domain
  const domain = { ...data.domain }
  if (typeof domain.chainId === 'string') domain.chainId = Number(domain.chainId)
  if (session.hardware) return (await import('./hw/signer')).signEvmTyped(session, { domain, types, primaryType: data.primaryType, message: data.message } as never)
  const account = evmAccount(session.mnemonic, session.account)
  return account.signTypedData({ domain, types, primaryType: data.primaryType, message: data.message } as never)
}

export type EvmCall = { from: string; to?: string; value?: string; data?: Hex }
export function callParams(params: Params) {
  const [call] = params as [EvmCall]
  if (!call || typeof call !== 'object') throw new Error('The app sent an unreadable transaction.')
  return call
}

const MAX_UINT160 = (1n << 160n) - 1n

/** What a contract call does, for the common token, permission and item calls. */
export function describeCall(call: EvmCall, chainId: number) {
  const data = call.data && call.data !== '0x' ? call.data.toLowerCase() : ''
  if (!data || !call.to) return undefined
  const known = (contract: string) => tokens.find((entry) => networks[entry.network]?.chainId === chainId && entry.contract.toLowerCase() === contract.toLowerCase())
  const token = known(call.to)
  const selector = data.slice(0, 10)
  const word = (index: number) => {
    const value = data.slice(10 + index * 64, 10 + (index + 1) * 64)
    if (value.length !== 64) throw new Error('short')
    return value
  }
  const number = (hex: string) => BigInt('0x' + hex)
  // Only a known token's second word is an amount, on other contracts it can be an item id.
  const amount = (hex: string, asset = token, max = 2n ** 256n - 1n) => {
    const value = number(hex)
    if (value >= max / 2n) return 'Unlimited'
    return asset ? `${formatAmount(value, asset.decimals)} ${asset.symbol}` : value.toString()
  }
  const address = (hex: string) => getAddress('0x' + hex.slice(24))
  const raw = !token
  try {
    if (selector === '0x095ea7b3' || selector === '0x39509351') {
      // On an NFT contract the same call hands out one item, and its number sits where the amount would.
      const item = selector === '0x095ea7b3' && !token ? number(word(1)).toString() : undefined
      return { kind: 'approve' as const, label: 'Token permission', spender: address(word(0)), amount: amount(word(1)), token: token?.symbol, raw, selector, item }
    }
    if (selector === '0xa22cb465') return { kind: 'approve' as const, label: 'Collection permission', spender: address(word(0)), amount: number(word(1)) ? 'All items' : 'Removed', token: undefined, raw: false, selector }
    // Permit2 approve(token, spender, amount, expiration).
    if (selector === '0x87517c45') {
      const asset = known(address(word(0)))
      return { kind: 'approve' as const, label: 'Token permission', spender: address(word(1)), amount: amount(word(2), asset, MAX_UINT160), token: asset?.symbol, raw: !asset, selector, contract: address(word(0)) }
    }
    if (selector === '0xa9059cbb') return { kind: 'transfer' as const, label: 'Token transfer', to: address(word(0)), amount: amount(word(1)), token: token?.symbol, raw, selector }
    if (selector === '0x23b872dd') return { kind: 'transfer' as const, label: 'Token transfer', from: address(word(0)), to: address(word(1)), amount: amount(word(2)), token: token?.symbol, raw, selector }
    if (selector === '0x42842e0e' || selector === '0xb88d4fde') return { kind: 'transfer' as const, label: 'Item transfer', from: address(word(0)), to: address(word(1)), amount: `#${number(word(2))}`, token: undefined, raw: false, selector }
    if (selector === '0xf242432a') return { kind: 'transfer' as const, label: 'Item transfer', from: address(word(0)), to: address(word(1)), amount: `${number(word(3))} × #${number(word(2))}`, token: undefined, raw: false, selector }
    if (selector === '0x2eb2c2d6') return { kind: 'transfer' as const, label: 'Item transfer', from: address(word(0)), to: address(word(1)), amount: 'Several items', token: undefined, raw: false, selector }
  } catch { /* Unknown layout. */ }
  // Something other than a plain transfer or approval on a token contract: worth a second look.
  return { kind: 'call' as const, label: 'Contract call', selector, data, onToken: Boolean(token) }
}

// Solana

function decodeTransaction(value: string) {
  return getTransactionDecoder().decode(base64.decode(value)) as Transaction
}

async function solanaRpc<T>(endpoint: string, method: string, params: unknown[], signal: AbortSignal) {
  const response = await privateFetch(signal)(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  if (!response.ok) throw new Error('The Solana RPC returned an unsuccessful response.')
  const reply = await response.json() as { result?: T; error?: { message?: string } }
  if (reply.error) throw new Error(reply.error.message ?? 'The Solana RPC rejected the request.')
  return reply.result as T
}

const SYSTEM = '11111111111111111111111111111111'
const TOKEN_PROGRAMS = new Set(['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'])
const KNOWN_PROGRAMS = new Set([SYSTEM, ...TOKEN_PROGRAMS, 'ComputeBudget111111111111111111111111111111', 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo'])

type Compiled = {
  staticAccounts: string[]
  instructions?: { programAddressIndex: number; data?: Uint8Array }[]
  instructionHeaders?: { programAccountIndex: number }[]
  instructionPayloads?: { instructionData: Uint8Array }[]
  /** Version 0: accounts pulled in from lookup tables, not listed in staticAccounts. */
  addressTableLookups?: unknown[]
}

/** Programs and risky instructions a transaction calls directly. */
function readInstructions(value: string) {
  const { messageBytes } = decodeTransaction(value)
  const message = getCompiledTransactionMessageDecoder().decode(messageBytes) as unknown as Compiled
  const list = message.instructions?.map((entry) => ({ program: message.staticAccounts[entry.programAddressIndex], data: entry.data ?? new Uint8Array() }))
    ?? (message.instructionHeaders ?? []).map((entry, index) => ({ program: message.staticAccounts[entry.programAccountIndex], data: message.instructionPayloads?.[index]?.instructionData ?? new Uint8Array() }))
  let approve = false, authority = false, unknown = 0
  for (const { program, data } of list) {
    if (TOKEN_PROGRAMS.has(program)) {
      // Approve, ApproveChecked, SetAuthority.
      if (data[0] === 4 || data[0] === 13) approve = true
      if (data[0] === 6) authority = true
    } else if (program === SYSTEM) {
      // Assign and AssignWithSeed hand the account to another program.
      const kind = data.length >= 4 ? new DataView(data.buffer, data.byteOffset, 4).getUint32(0, true) : -1
      if (kind === 1 || kind === 10) authority = true
    } else if (!KNOWN_PROGRAMS.has(program)) unknown++
  }
  return { approve, authority, unknown, accounts: message.staticAccounts, lookups: (message.addressTableLookups?.length ?? 0) > 0 }
}

type TokenState = { mint: string; owner: string; amount: bigint; delegate?: string }
/** SPL token account layout: mint, owner, amount, delegate option. */
function readTokenAccount(data?: [string, string] | string[]): TokenState | undefined {
  const raw = data?.[0] ? base64.decode(data[0]) : undefined
  if (!raw || raw.length < 108) return undefined
  const view = new DataView(raw.buffer, raw.byteOffset, raw.length)
  return {
    mint: base58.encode(raw.slice(0, 32)), owner: base58.encode(raw.slice(32, 64)), amount: view.getBigUint64(64, true),
    delegate: view.getUint32(72, true) === 1 ? base58.encode(raw.slice(76, 108)) : undefined,
  }
}

type RpcAccount = { lamports: number; owner: string; data: [string, string] } | null
type SolanaPreview = {
  fails: boolean; failed: boolean; change?: bigint; tokens: { mint: string; symbol?: string; decimals?: number; change: bigint }[]; approve: boolean; authority: boolean; unknown: number
  /** Not every token account could be watched, so a token could leave without showing here. */
  partial?: boolean
}

/** Test-run Solana transactions and show what leaves the wallet: SOL, tokens, and permissions handed out. */
export async function previewSolana(owner: string, endpoint: string, transactions: string[], signal: AbortSignal): Promise<SolanaPreview> {
  const read = transactions.map(readInstructions)
  const result: SolanaPreview = {
    fails: false, failed: false, tokens: [], unknown: read.reduce((sum, entry) => sum + entry.unknown, 0),
    approve: read.some((entry) => entry.approve), authority: read.some((entry) => entry.authority),
  }
  const [balance, ...owned] = await Promise.all([
    solanaRpc<{ value: number }>(endpoint, 'getBalance', [owner, { commitment: 'confirmed' }], signal),
    ...[...TOKEN_PROGRAMS].map((programId) => solanaRpc<{ value: { pubkey: string; account: NonNullable<RpcAccount> }[] }>(endpoint, 'getTokenAccountsByOwner', [owner, { programId }, { encoding: 'base64', commitment: 'confirmed' }], signal)),
  ])
  // Accounts the transactions name first, the simulation only returns up to 100.
  const named = new Set(read.flatMap((entry) => entry.accounts))
  const held = owned.flatMap((list) => list.value).map((entry) => ({ address: entry.pubkey, before: readTokenAccount(entry.account.data) }))
    .filter((entry): entry is { address: string; before: TokenState } => Boolean(entry.before))
    .sort((a, b) => Number(named.has(b.address)) - Number(named.has(a.address)))
  const accounts = held.slice(0, 60)
  // Accounts from lookup tables aren't named above, so with more than 60 one of them could be left out.
  if (held.length > accounts.length && (read.some((entry) => entry.lookups) || held.slice(60).some((entry) => named.has(entry.address)))) result.partial = true
  const changes = new Map<string, bigint>()
  let change = 0n
  for (const transaction of transactions) {
    const simulation = await solanaRpc<{ value: { err: unknown; accounts?: RpcAccount[] } }>(endpoint, 'simulateTransaction', [transaction, {
      encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed',
      accounts: { encoding: 'base64', addresses: [owner, ...accounts.map((entry) => entry.address)] },
    }], signal)
    if (simulation.value.err) result.fails = true
    const [wallet, ...after] = simulation.value.accounts ?? []
    if (!wallet) { result.failed = true; continue }
    change += BigInt(wallet.lamports) - BigInt(balance.value)
    // The wallet itself moved to another program.
    if (wallet.owner && wallet.owner !== SYSTEM) result.authority = true
    accounts.forEach((entry, index) => {
      const state = after[index] ? readTokenAccount(after[index]!.data) : undefined
      const amount = state?.amount ?? 0n
      if (amount !== entry.before.amount) changes.set(entry.before.mint, (changes.get(entry.before.mint) ?? 0n) + amount - entry.before.amount)
      if (state && state.owner !== entry.before.owner) result.authority = true
      if (state?.delegate && state.delegate !== entry.before.delegate) result.approve = true
    })
  }
  if (!result.failed) result.change = change
  // Symbols for known tokens, decimals from the chain for the rest.
  const mints = [...changes.keys()]
  const unknownMints = mints.filter((mint) => !tokens.some((token) => token.network === 'solana-main' && token.contract === mint)).slice(0, 16)
  const decimals = new Map<string, number>()
  if (unknownMints.length) {
    const info = await solanaRpc<{ value: RpcAccount[] }>(endpoint, 'getMultipleAccounts', [unknownMints, { encoding: 'base64', commitment: 'confirmed' }], signal).catch(() => undefined)
    info?.value.forEach((account, index) => {
      const raw = account?.data?.[0] ? base64.decode(account.data[0]) : undefined
      if (raw && raw.length > 44) decimals.set(unknownMints[index], raw[44])
    })
  }
  result.tokens = mints.map((mint) => {
    const token = tokens.find((entry) => entry.network === 'solana-main' && entry.contract === mint)
    return { mint, symbol: token?.symbol, decimals: token?.decimals ?? decimals.get(mint), change: changes.get(mint)! }
  }).filter((entry) => entry.change !== 0n)
  return result
}

export function formatTokenChange(entry: SolanaPreview['tokens'][number]) {
  const value = entry.change < 0n ? -entry.change : entry.change
  const sign = entry.change < 0n ? '−' : '+'
  const name = entry.symbol ?? `${entry.mint.slice(0, 4)}…${entry.mint.slice(-4)}`
  return `${sign}${entry.decimals === undefined ? value.toString() : formatAmount(value, entry.decimals)} ${name}`
}

export function formatLamports(value: bigint) {
  const sign = value < 0n ? '−' : value > 0n ? '+' : ''
  return `${sign}${formatAmount(value < 0n ? -value : value, 9)} SOL`
}

const offchainPrefix = new Uint8Array([0xff, ...new TextEncoder().encode('solana offchain')])

/**
 * Only plain text (or Solana off-chain messages) is signed. Anything else could be a
 * transaction message, and a signature over that is a valid transaction signature.
 */
export function solanaMessage(params: Params) {
  const { message } = (params ?? {}) as { message?: unknown }
  if (typeof message !== 'string' || !message) throw new Error('The app sent an unreadable message.')
  let bytes: Uint8Array
  try { bytes = base58.decode(message) } catch { throw new Error('The app sent an unreadable message.') }
  const offchain = offchainPrefix.every((byte, index) => bytes[index] === byte)
  // An off-chain message carries its text inside: show that text, never the encoded blob.
  const body = offchain ? offchainText(bytes) : bytes
  let text: string
  try { text = body ? new TextDecoder('utf-8', { fatal: true }).decode(body) : '' } catch { text = '' }
  // eslint-disable-next-line no-control-regex
  if (!text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text) || hiddenCharacters.test(text)) throw new Error('This message isn’t readable text, so Still won’t sign it. It could be a hidden transaction.')
  return { bytes, text }
}

/** Off-chain message version 0: prefix, version, app domain, format, signers, length, text. Undefined if it doesn't parse. */
function offchainText(bytes: Uint8Array) {
  let at = offchainPrefix.length
  if (bytes[at++] !== 0) return
  at += 32
  const format = bytes[at++]
  if (format === undefined || format > 2) return
  const signers = bytes[at++]
  if (!signers) return
  at += signers * 32
  if (at + 2 > bytes.length) return
  const length = bytes[at] | bytes[at + 1] << 8
  at += 2
  if (!length || at + length !== bytes.length) return
  return bytes.subarray(at)
}

export async function signSolanaMessage(session: Session, params: Params) {
  // The Solana app on a Ledger only signs transactions and its own message format, which apps asking for a plain signature don't accept.
  if (session.hardware) throw new Error('A hardware wallet can’t sign plain Solana messages. Transactions work.')
  const signer = await solanaKeypair(session.mnemonic, session.account)
  return { signature: base58.encode(await signBytes(signer.keyPair.privateKey, solanaMessage(params).bytes)) }
}

async function signOne(session: Session, value: string) {
  const transaction = decodeTransaction(value)
  if (session.hardware) {
    const own = session.addresses.solana as keyof typeof transaction.signatures
    if (!own || !(own in transaction.signatures)) throw new Error('This transaction isn’t for this wallet.')
    const made = await (await import('./hw/signer')).signSolana(session, new Uint8Array(transaction.messageBytes))
    const signed = { ...transaction, signatures: { ...transaction.signatures, [own]: made as SignatureBytes } }
    return { signature: base58.encode(made), transaction: getBase64EncodedWireTransaction(signed) as string }
  }
  const signer = await solanaKeypair(session.mnemonic, session.account)
  if (!(signer.address in transaction.signatures)) throw new Error('This transaction isn’t for this wallet.')
  const signed = await partiallySignTransaction([signer.keyPair], transaction)
  return { signature: base58.encode(signed.signatures[signer.address]!), transaction: getBase64EncodedWireTransaction(signed) as string }
}

export function solanaTransactions(method: string, params: Params): string[] {
  const value = params as { transaction?: string; transactions?: string[] }
  const list = method === 'solana_signAllTransactions' ? value.transactions ?? [] : [value.transaction ?? '']
  if (!list.length || list.some((entry) => typeof entry !== 'string' || !entry)) throw new Error('The app sent an unreadable transaction.')
  return list
}

export async function signSolana(session: Session, method: string, params: Params, endpoint: string, signal: AbortSignal) {
  const list = solanaTransactions(method, params)
  if (method === 'solana_signAllTransactions') return { transactions: (await Promise.all(list.map((entry) => signOne(session, entry)))).map((entry) => entry.transaction) }
  const signed = await signOne(session, list[0])
  if (method === 'solana_signTransaction') return signed
  signal.throwIfAborted()
  // The time limit starts once it's signed: reading it on a hardware wallet's screen can take a while.
  // The send's own check (preflight) refuses it if the app's blockhash ran out in the meantime.
  const sent = await solanaRpc<string>(endpoint, 'sendTransaction', [signed.transaction, { encoding: 'base64', preflightCommitment: 'confirmed' }], AbortSignal.any([signal, AbortSignal.timeout(30_000)]))
    .catch((problem: unknown) => {
      if (problem instanceof Error && /blockhash not found|block height exceeded/i.test(problem.message)) throw new Error('This request ran out of time before it was confirmed. Nothing was sent. Try again in the app.')
      throw problem
    })
  return { signature: sent }
}
