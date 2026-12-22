import { useCallback, useEffect, useRef, useState } from 'react'
import { loadWatched, saveWatched, type Preferences } from './storage'
import type { Session } from './vault'
import type { Watched } from './watch'
import type { WatchedBalance } from './watchBalances'

/** Opened again within this time, the sheet shows what it already has. */
const fresh = 60_000

/** Watched wallets while Still is unlocked: the saved list, and what each holds. Balances stay in memory and go with the lock. */
export function useWatched(session: Session | undefined, preferences: Preferences) {
  const vault = session?.vault
  const key = useRef<CryptoKey | undefined>(undefined)
  key.current = session?.activityKey
  const [list, setList] = useState<Watched[]>([])
  const [balances, setBalances] = useState<Record<string, WatchedBalance>>({})
  const [loading, setLoading] = useState<ReadonlySet<string>>(() => new Set())
  // The list couldn't be opened: saving now would write over it.
  const broken = useRef(false)
  const requests = useRef(new AbortController())
  const latest = useRef({ list, balances, loading, preferences })
  latest.current = { list, balances, loading, preferences }

  useEffect(() => {
    if (!vault || !key.current) return
    let open = true
    broken.current = false
    loadWatched(vault, key.current).then((items) => { if (open) setList(items) }, () => { broken.current = true })
    return () => { open = false; setList([]); setBalances({}) }
  }, [vault])

  // Lock, paused requests, another currency: what's still on its way isn't wanted anymore.
  useEffect(() => {
    const controller = new AbortController()
    requests.current = controller
    return () => { controller.abort(); setLoading(new Set()) }
  }, [vault, preferences.offline, preferences.currency])

  /** Reads balances, two wallets at a time so a long list stays under the server's limit. `again` also for ones read a moment ago. */
  const load = useCallback(async (wallets: Watched[], again = false) => {
    const { balances, loading, preferences } = latest.current
    if (preferences.offline) return
    const { signal } = requests.current
    const queue = wallets.filter(({ id }) => !loading.has(id) && (again || !balances[id] || balances[id].failed.length > 0 || balances[id].currency !== preferences.currency || Date.now() - balances[id].at > fresh))
    if (!queue.length) return
    // Taken now: the queue is already emptying by the time React runs this.
    const started = queue.map(({ id }) => id)
    setLoading((current) => new Set([...current, ...started]))
    const work = async () => {
      for (let next = queue.shift(); next && !signal.aborted; next = queue.shift()) {
        const { id } = next
        const result = await import('./watchBalances').then(({ watchedBalance }) => watchedBalance(next!, preferences.rpc, preferences.currency, signal))
          .catch((): WatchedBalance => ({ holdings: [], failed: [], unavailable: true, prices: {}, currency: preferences.currency, at: 0 }))
        if (signal.aborted) return
        setBalances((current) => ({ ...current, [id]: result }))
        setLoading((current) => { const rest = new Set(current); rest.delete(id); return rest })
      }
    }
    await Promise.all([work(), work()])
  }, [])

  const save = useCallback(async (items: Watched[]) => {
    if (!vault || !key.current || broken.current) throw new Error('This browser could not save your preferences.')
    try { await saveWatched(vault, key.current, items) } catch { throw new Error('This browser could not save your preferences.') }
    setList(items)
  }, [vault])
  const add = useCallback((entry: Watched) => save([...latest.current.list, entry]), [save])
  const remove = useCallback(async (id: string) => {
    await save(latest.current.list.filter((entry) => entry.id !== id))
    setBalances(({ [id]: _, ...rest }) => rest)
  }, [save])

  return { list, balances, loading, load, add, remove }
}
