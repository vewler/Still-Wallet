type Reading = { at: number; amount: bigint }

/** Nodes run a little behind each other. A balance that was still there this recently isn't new money, one of them is just late. */
const LAG = 2 * 60_000

/** Tells from one balance load to the next which coins got more. Kept in memory only, while the wallet is open. */
export function watchArrivals() {
  const seen = new Map<string, Reading[]>()
  return {
    /** The assets that went up. The first look at one only sets where it starts, unless `fromZero` says it wasn't there before. */
    note(wallet: string, amounts: Record<string, bigint>, fromZero = false, now = Date.now()) {
      return Object.entries(amounts).filter(([asset, amount]) => {
        const key = `${wallet}/${asset}`
        const before = seen.get(key) ?? (fromZero ? [{ at: 0, amount: 0n }] : [])
        const recent = before.filter((_, index) => index === before.length - 1 || now - before[index + 1].at < LAG)
        seen.set(key, [...recent, { at: now, amount }])
        return recent.length > 0 && recent.every((reading) => amount > reading.amount)
      }).map(([asset]) => asset)
    },
    clear() { seen.clear() },
  }
}
