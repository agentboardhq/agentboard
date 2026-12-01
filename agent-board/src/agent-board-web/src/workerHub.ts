import { createContext, useContext, useSyncExternalStore } from 'react'
import type { Api } from './api'
import type { Connection } from './useHub'

// Share hints from the existing socket, keyed by authenticated API identity. A panel never
// opens a second connection or treats a hub payload as permission to display a message.
type State = { revision: number; connection: Connection }
export const WorkerHubSource = createContext<Api | null>(null)
const feeds = new WeakMap<Api, { state: State; listeners: Set<() => void> }>()
function feed(api: Api) {
  let value = feeds.get(api)
  if (!value) {
    value = { state: { revision: 0, connection: 'Connecting' }, listeners: new Set() }
    feeds.set(api, value)
  }
  return value
}
export function workerHubChanged(api: Api, connection?: Connection) {
  const value = feed(api)
  value.state = { revision: value.state.revision + 1, connection: connection ?? value.state.connection }
  value.listeners.forEach(listener => listener())
}
export function useWorkerHub(api: Api) {
  const source = useContext(WorkerHubSource)
  const value = feed(source ?? api)
  return useSyncExternalStore(listener => {
    value.listeners.add(listener)
    return () => { value.listeners.delete(listener) }
  }, () => value.state)
}
