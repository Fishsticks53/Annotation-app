// MV3 service worker. Chrome may stop it when idle, so it must hold no state
// that cannot be rebuilt on wake. Milestone 2 adds the helper WebSocket here.

chrome.runtime.onInstalled.addListener(() => {
  // Clicking the toolbar icon opens the side panel.
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((error: unknown) => {
    console.error('[annotate] could not set side panel behavior', error)
  })
})
