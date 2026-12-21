import { createContext, useContext } from 'react'
import type { Data, Work, Role, T } from './model'
export interface Hub {
  t: T
  ar: boolean
  role: Role
  person: string
  screen: string
  detail: string
  data: Data
  work: Work
  money: (fils: number) => string
  open: (id: string) => void
  close: () => void
  go: (screen: string, detail?: string) => void
  notify: (text: string) => void
  mutate: (message: string, recipe: (draft: Data) => void) => boolean
}
export const HubContext = createContext<Hub | null>(null)
export function useHub() {
  const hub = useContext(HubContext)
  if (!hub) throw Error('Missing hub')
  return hub
}
