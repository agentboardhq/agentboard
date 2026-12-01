// The board's live channel. It sat inside useBoard, which meant the cursor logic and a dialled-out
// WebSocket could only ever be mounted together -- and the connection state machine itself, the part
// with four transitions and two retry paths, had no way to be driven except by a real socket failing.
// The two files now answer separate questions: this one owns *whether the socket is up*, useBoard owns
// *when to re-read*. The hub tells the board things happened; it never touches what the board holds.

import { useEffect, useRef, useState } from 'react'
import { HttpTransportType, HubConnectionBuilder, LogLevel } from '@microsoft/signalr'
import { hubTicket } from './api'
import { workerHubChanged } from './workerHub'
import type { Api, MessageResolved, TaskChange, WikiChange } from './api'

export type Connection = 'Connecting' | 'Live' | 'Reconnecting' | 'Polling'

/**
 * What the hub reports upward. `connected` and `reconnected` are deliberately separate: a first
 * connection finds the board already loaded by its own entry read, while a regained one has a gap
 * behind it during which every event went nowhere, so the wiki and task views must be told to re-read
 * too and not just the message feed.
 */
export type HubEvents = {
  messageCreated: () => void
  messageResolved: (change: MessageResolved) => void
  wikiChanged: (change: WikiChange) => void
  taskChanged: (change: TaskChange) => void
  connected: () => void
  reconnected: () => void
}

// Long enough that a server restart is over before the next attempt, short enough that a human waiting
// on the tab does not reach for reload first.
const RETRY_MS = 5000

export function useHub(api: Api, events: HubEvents, enabled = true): Connection {
  const [connection, setConnection] = useState<Connection>('Connecting')
  // Events are read through a ref rather than declared as a dependency. The board rebuilds this object
  // on every render, and a dependency on it would drop the socket and spend a fresh single-use ticket
  // once per keystroke in the composer.
  const latest = useRef(events)
  useEffect(() => { latest.current = events })

  useEffect(() => {
    if (!enabled) { setConnection('Polling'); return }
    let disposed = false
    const hub = new HubConnectionBuilder()
      // The long-lived token is no longer accepted in a query string. With negotiation the stock client
      // presents the same factory value twice -- header on negotiate, query string on the upgrade -- and
      // the second presentation is a spent ticket, so one attempt must equal one ticket. The factory runs
      // again on every reconnect attempt, which is exactly how a reconnect gets a fresh one.
      .withUrl('/hubs/board', { accessTokenFactory: () => hubTicket(api), skipNegotiation: true, transport: HttpTransportType.WebSockets })
      .withAutomaticReconnect().configureLogging(LogLevel.Error).build()
    hub.on('messageCreated', () => { workerHubChanged(api); latest.current.messageCreated() })
    hub.on('workerActivityChanged', () => { workerHubChanged(api) })
    hub.on('workerStatusChanged', () => { workerHubChanged(api) })
    hub.on('workerConversationChanged', () => { workerHubChanged(api) })
    hub.on('messageResolved', (change: MessageResolved) => { workerHubChanged(api); latest.current.messageResolved(change) })
    hub.on('wikiChanged', (change: WikiChange) => latest.current.wikiChanged(change))
    hub.on('taskChanged', (change: TaskChange) => latest.current.taskChanged(change))
    hub.onreconnecting(() => { if (!disposed) setConnection('Reconnecting') })
    hub.onreconnected(() => { if (!disposed) { setConnection('Live'); workerHubChanged(api, 'Live'); latest.current.reconnected() } })
    let retry: ReturnType<typeof setTimeout>
    async function start() {
      try { await hub.start(); if (!disposed) { setConnection('Live'); workerHubChanged(api, 'Live'); latest.current.connected() } }
      catch { if (!disposed) { setConnection('Polling'); retry = setTimeout(start, RETRY_MS) } }
    }
    hub.onclose(() => { if (!disposed) { setConnection('Polling'); retry = setTimeout(start, RETRY_MS) } })
    void start()
    return () => { disposed = true; clearTimeout(retry); void hub.stop() }
  }, [api, enabled])

  useEffect(() => { workerHubChanged(api, connection) }, [api, connection])
  return connection
}
