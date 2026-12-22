import type { Permission } from './permissions'

/** What it could take right now, in base units or items. Unset for a collection that doesn't say how many this wallet has. */
export function takable({ kind, amount, held, cap }: Pick<Permission, 'kind' | 'amount' | 'held' | 'cap'>) {
  if (kind === 'item') return 1n
  if (kind === 'all') return held
  const limit = cap !== undefined && cap < amount ? cap : amount
  return held === undefined || limit < held ? limit : held
}
