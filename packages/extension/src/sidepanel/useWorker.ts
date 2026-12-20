import { useCallback, useEffect, useRef, useState } from 'react'
import { PANEL_PORT, type ConnectionStatus, type PanelRequest, type TabState, type WorkerMessage } from '../messages.ts'
import type { QueueView } from '../queue/types.ts'
import { isInspectableUrl } from '../picked.ts'

type Waiter = { resolve: (result: unknown) => void; reject: (error: Error) => void }

/** Connects to the service worker and exposes the helper status, per-tab state and a request function. */
export function useWorker() {
  const [status, setStatus] = useState<ConnectionStatus>({ kind: 'checking' })
  const [tabStates, setTabStates] = useState<ReadonlyMap<number, TabState>>(new Map())
  const [queue, setQueue] = useState<QueueView | null>(null)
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
        if (message.type === 'tab-state') {
          setTabStates((old) => new Map(old).set(message.tabId, message.state))
          return
        }
        if (message.type === 'queue') {
          setQueue(message.view)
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

  const request = useCallback(<T = unknown>(body: PanelRequest) => {
    const requestId = nextId.current++
    return new Promise<T>((resolve, reject) => {
      waiters.current.set(requestId, { resolve: resolve as (result: unknown) => void, reject })
      portRef.current?.postMessage({ ...body, requestId })
    })
  }, [])

  const rememberTab = useCallback((tabId: number, state: TabState) => {
    setTabStates((old) => new Map(old).set(tabId, state))
  }, [])

  return { status, tabStates, queue, request, rememberTab }
}

export interface ActiveTab {
  id: number
  /** True for http pages on localhost or 127.0.0.1, the only pages the picker runs on. */
  inspectable: boolean
  url: string | undefined
}

/** The active tab in the window this side panel belongs to. */
export function useActiveTab(): ActiveTab | null {
  const [tab, setTab] = useState<ActiveTab | null>(null)

  useEffect(() => {
    let windowId: number | undefined
    let disposed = false

    const read = async () => {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true })
      if (disposed) return
      windowId = active?.windowId
      setTab(active?.id === undefined ? null : { id: active.id, inspectable: isInspectableUrl(active.url), url: active.url })
    }

    const onActivated = (info: chrome.tabs.OnActivatedInfo) => {
      if (windowId === undefined || info.windowId === windowId) void read()
    }
    const onUpdated = (tabId: number, change: chrome.tabs.OnUpdatedInfo) => {
      if ((change.url !== undefined || change.status !== undefined) && tabId === tab?.id) void read()
    }

    void read()
    chrome.tabs.onActivated.addListener(onActivated)
    chrome.tabs.onUpdated.addListener(onUpdated)
    return () => {
      disposed = true
      chrome.tabs.onActivated.removeListener(onActivated)
      chrome.tabs.onUpdated.removeListener(onUpdated)
    }
  }, [tab?.id])

  return tab
}
