export const HELPER_VERSION = '0.0.0'

/** Loopback only. The helper must never bind to 0.0.0.0. */
export const HELPER_HOST = '127.0.0.1'

/** The helper picks a free port from this range and records it in .annotate/helper.json. */
export const HELPER_PORT_RANGE = { first: 5750, last: 5759 } as const

/** Folder in the user's project that holds helper state. */
export const STATE_DIR = '.annotate'

/** Value of `name` in the /health response, so the extension can tell a helper from another server. */
export const HELPER_NAME = 'annotate-helper'
