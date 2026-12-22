import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { debugOn, debugWallet } from './debug'
import { activeNetworks, defaultEndpoint, networks, type NetworkId } from './networks'
import type { NetworkPermissions, Permission } from './permissions'
import { readGiven, type ActivityItem, type Preferences } from './storage'
import type { Session } from './vault'

/** One network's answer. An older one stays while a new one is on its way. */
type Reading = { state: 'waiting' | 'done' | 'failed'; at?: number; answer?: NetworkPermissions; /** The last look failed and no newer one is in yet. */ missed?: boolean }
/** A row while it's being taken back, and after a try that didn't go through. */
export type Removal = { state: 'removing' | 'failed'; item: ActivityItem }

/** A node can lag behind the one that confirmed: only after this long does a permission that's still there count as not removed. */
const lag = 30_000

/** Networks where an app can be allowed to move someone's coins. */
const checked = () => activeNetworks('main').filter((network) => network.chainId !== undefined || network.chain === 'solana' || network.chain === 'tron')

/** Who may spend from the open wallet. Read when the page asks, kept in memory until the wallet locks or changes. */
export function usePermissions(session: Session | undefined, preferences: Preferences, items: ActivityItem[], route: string, checkRevokes: (signal: AbortSignal) => Promise<void>) {
  const [readings, setReadings] = useState<Partial<Record<NetworkId, Reading>>>({})
  const requests = useRef(new AbortController())
  const latest = useRef({ session, preferences, items, readings })
  latest.current = { session, preferences, items, readings }
  /** Goes up with every fresh start. */
  const [epoch, setEpoch] = useState(0)
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set())
  /** Removals that confirmed while Still was open and that a fresh look has yet to agree with: when that was. */
  const [settling, setSettling] = useState<ReadonlyMap<string, number>>(() => new Map())
  const waited = useRef(new Set<string>())

  // Another wallet, a lock, other nodes, Tor or debug mode: nothing read before counts anymore.
  const source = `${session?.id}|${preferences.offline}|${JSON.stringify(preferences.rpc)}|${route}`
  useEffect(() => {
    const controller = new AbortController()
    requests.current = controller
    waited.current.clear()
    setSettling(new Map())
    setReadings({})
    setDismissed(new Set())
    setEpoch((count) => count + 1)
    return () => controller.abort()
  }, [source])

  /** Asks every network, or only the ones that failed. */
  const load = useCallback(async (only?: NetworkId[]) => {
    const { session, preferences, items } = latest.current
    if (!session || preferences.offline) return
    const { signal } = requests.current
    const list = checked().filter((network) => (!only || only.includes(network.id)) && latest.current.readings[network.id]?.state !== 'waiting')
    if (!list.length) return
    if (!only) {
      // What was said about a removal that didn't work is said once: the fresh list speaks for itself.
      setSettling((current) => new Map([...current].filter(([, since]) => Date.now() < since + lag)))
      setDismissed(new Set(items.filter((item) => item.kind === 'revoke' && (item.status === 'failed' || item.status === 'expired')).map((item) => item.hash)))
    }
    setReadings((current) => ({ ...current, ...Object.fromEntries(list.map((network) => [network.id, { ...current[network.id], state: 'waiting' }])) }))
    const given = readGiven(session.id)
    const permissions = import('./permissions')
    await Promise.all(list.map(async (network, index) => {
      const at = Date.now()
      const read = async (): Promise<NetworkPermissions> => {
        const { debugPermissions, readPermissions } = await permissions
        if (debugOn()) {
          await new Promise((done) => setTimeout(done, 300 + index * 70))
          return debugPermissions(network, debugWallet(session.id))
        }
        return readPermissions(network, preferences.rpc[network.id] ?? defaultEndpoint(network), session.addresses, given.filter((entry) => entry.network === network.id), signal)
      }
      // Public providers drop the odd call, so each network gets one more try.
      const answer = await read().catch(async () => {
        if (signal.aborted) return undefined
        await new Promise((done) => setTimeout(done, 900))
        return signal.aborted ? undefined : read().catch(() => undefined)
      })
      if (signal.aborted) return
      setReadings((current) => ({ ...current, [network.id]: answer ? { state: 'done', at, answer } : { ...current[network.id], state: 'failed', missed: true } }))
    }))
  }, [])

  const revokes = useMemo(() => items.filter((item) => item.kind === 'revoke' && item.permission), [items])
  // Went from waiting to confirmed in here. A receipt only says the transaction ran, so the network is asked again what stands.
  useEffect(() => {
    const now = revokes.filter((item) => item.status === 'confirmed' && waited.current.delete(item.hash)).map((item) => item.hash)
    for (const item of revokes) if (item.status === 'submitted' || item.status === 'unknown') waited.current.add(item.hash)
    if (now.length) setSettling((current) => new Map([...current, ...now.map((hash) => [hash, Date.now()] as const)]))
  }, [revokes])

  const removals = useMemo(() => {
    const result = new Map<string, Removal>()
    // Newest first: only the last try says how a row is doing.
    for (const item of [...revokes].sort((a, b) => b.created - a.created)) {
      const id = item.permission!.id
      if (result.has(id)) continue
      // One the network never answered about doesn't hold the row forever.
      if (item.status === 'submitted' || item.status === 'unknown') { if (Date.now() - item.created < 3_600_000) result.set(id, { state: 'removing', item }) }
      else if (item.status === 'confirmed') {
        const since = settling.get(item.hash)
        if (since !== undefined) result.set(id, { state: (readings[item.network]?.at ?? 0) > since + lag ? 'failed' : 'removing', item })
      }
      else if ((item.status === 'failed' || item.status === 'expired') && !dismissed.has(item.hash)) result.set(id, { state: 'failed', item })
    }
    return result
  }, [revokes, dismissed, settling, readings])

  const list = useMemo(() => Object.values(readings).flatMap((reading) => reading?.answer?.list ?? []), [readings])

  // Looks again until the permission is off the list, or it's clear that it stays.
  useEffect(() => {
    if (!settling.size) return
    const open = revokes.filter((item) => settling.has(item.hash))
    const gone = open.filter((item) => { const { answer, at = 0 } = readings[item.network] ?? {}; return answer && at > settling.get(item.hash)! && !answer.list.some((entry) => entry.id === item.permission!.id) })
    if (gone.length) { setSettling((current) => new Map([...current].filter(([hash]) => !gone.some((item) => item.hash === hash)))); return }
    const due = open.filter((item) => (readings[item.network]?.at ?? 0) <= settling.get(item.hash)! + lag)
    if (!due.length || due.some((item) => readings[item.network]?.state === 'waiting')) return
    const again = due.some((item) => readings[item.network]?.state === 'failed') ? 15_000 : due.some((item) => (readings[item.network]?.at ?? 0) > settling.get(item.hash)!) ? 5_000 : 1_200
    const timer = setTimeout(() => void load([...new Set(due.map((item) => item.network))]), again)
    return () => clearTimeout(timer)
  }, [settling, readings, revokes, load])

  const waiting = [...removals.values()].some((entry) => entry.state === 'removing')
  /** While the page is open: follows removals until they're through. */
  const follow = useCallback(() => {
    const controller = new AbortController()
    let round = 0
    let timer: ReturnType<typeof setTimeout>
    const next = () => { timer = setTimeout(() => { void (document.hidden ? Promise.resolve() : checkRevokesRef.current(controller.signal)).catch(() => {}).finally(() => { if (!controller.signal.aborted) next() }) }, round++ < 15 ? 4_000 : 15_000) }
    next()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [])
  const checkRevokesRef = useRef(checkRevokes)
  checkRevokesRef.current = checkRevokes

  const entries = Object.entries(readings) as [NetworkId, Reading][]
  const named = (test: (reading: Reading) => boolean) => entries.filter(([, reading]) => test(reading)).map(([id]) => networks[id])
  return {
    epoch, list, removals, waiting, load, follow,
    total: entries.length,
    checking: entries.filter(([, reading]) => reading.state === 'waiting').length,
    failed: named((reading) => reading.state === 'failed'),
    missed: named((reading) => !!reading.missed),
    answered: named((reading) => !!reading.answer),
    complete: named((reading) => !reading.missed && reading.answer?.complete === true),
    partial: named((reading) => !reading.missed && reading.answer?.complete === false),
  }
}
export type Permissions = ReturnType<typeof usePermissions>
export type { Permission }
