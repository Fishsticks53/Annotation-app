import { useCallback, useEffect, useRef, useState } from 'react'
import type { ResolvedLocation } from '../helper-client.ts'
import { PANEL_PORT, type ConnectionStatus, type PanelRequest, type WorkerMessage } from '../messages.ts'

type Waiter = { resolve: (result: ResolvedLocation | undefined) => void; reject: (error: Error) => void }

/** Connects to the service worker and exposes the helper status plus a request function. */
export function useWorker() {
  const [status, setStatus] = useState<ConnectionStatus>({ kind: 'checking' })
  const portRef = useRef<chrome.runtime.Port | null>(null)
  const waiters = useRef(new Map<number, Waiter>())
  const nextId = useRef(1)

  useEffect(() => {
    let disposed = false
    let port: chrome.runtime.Port

    const open = () => {
      port = chrome.runtime.connect({ name: PANEL_PORT })
      portRef.current = port
      port.onMessage.addListener((message: WorkerMessage) => {
        if (message.type === 'status') {
          setStatus(message.status)
          return
        }
        const waiter = waiters.current.get(message.requestId)
        if (!waiter) return
        waiters.current.delete(message.requestId)
        if (message.ok) waiter.resolve(message.result)
        else waiter.reject(new Error(message.error))
      })
      // Chrome stops an idle service worker and drops the port; reconnect so the panel keeps working.
      port.onDisconnect.addListener(() => {
        for (const waiter of waiters.current.values()) waiter.reject(new Error('Lost contact with the extension. Try again.'))
        waiters.current.clear()
        if (!disposed) open()
      })
    }
    open()
    return () => {
      disposed = true
      port.disconnect()
    }
  }, [])

  const request = useCallback((body: PanelRequest) => {
    const requestId = nextId.current++
    return new Promise<ResolvedLocation | undefined>((resolve, reject) => {
      waiters.current.set(requestId, { resolve, reject })
      portRef.current?.postMessage({ ...body, requestId })
    })
  }, [])

  return { status, request }
}
