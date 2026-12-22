/*
 * A browser can hold more than one vault: the first one, and decoys next to it (vault.ts, createDecoy).
 * The first vault keeps the storage keys it always had. Every other vault gets its own copy of each key, with its ID behind it,
 * so nothing one wallet does shows up in, or writes over, another.
 */
export const SPARE_KEY = 'still.vaults.v1'

/** Vaults next to the first one that this page has seen. Kept after one is deleted, so a late write can't land on the first vault's keys. */
const seen = new Set<string>()

/** IDs of the vaults next to the first one. */
export function spareIds(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(SPARE_KEY) ?? '[]') as { id?: unknown }[]
    const ids = Array.isArray(list) ? list.map((entry) => entry?.id).filter((id): id is string => typeof id === 'string') : []
    for (const id of ids) seen.add(id)
    return ids
  } catch { return [] }
}

export const isSpare = (vault: string) => seen.has(vault) || spareIds().includes(vault)

/** Remember a vault as one next to the first before it is saved, so its data never touches the first vault's keys. */
export function rememberSpare(vault: string) { seen.add(vault) }

/** Where this vault keeps what other versions keep once per browser. */
export const vaultKey = (key: string, vault: string) => isSpare(vault) ? `${key}.${vault}` : key

/** The vault whose settings are in use. Nothing open: the first one's, which is also what the lock screen goes by. */
let open: string | undefined

/** Call when a vault opens (its ID) or locks (nothing). True when other settings are in use now. */
export function settingsOf(vault?: string) {
  const next = vault && isSpare(vault) ? vault : undefined
  if (next === open) return false
  open = next
  return true
}

export const scoped = (key: string) => open ? `${key}.${open}` : key
export const spareOpen = () => open !== undefined

/** A decoy was deleted from inside: for the rest of this visit the app shows no wallet. */
let emptied = false
export function setEmptied(value: boolean) { emptied = value }
export const isEmptied = () => emptied
