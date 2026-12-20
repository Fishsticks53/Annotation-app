// What the edit panel says before saving an edit that reaches more than the
// picked element (spec: "Usage site vs definition site" and the Shared
// components risk). v1 warns and then writes to the component; the scope
// picker that could write at the usage site instead comes in v1.x. Kept free
// of React and chrome.* APIs for tests.

import type { SharedUse } from '../helper-client.ts'

export interface SaveWarning {
  /** Shown above the classes while drafting. */
  notice: string
  /** Shown after the first Save press; the second press saves. */
  confirm: string
  /** The Save button's label while confirming. */
  saveLabel: string
}

/**
 * Null when the edit changes only the picked element. Otherwise what to say:
 * the component is rendered in more than one place in the code, or this line
 * renders more than one element on the page, or both.
 */
export function saveWarning(
  location: { file: string; line: number; component: string | null; sharedUse: SharedUse | null },
  instances: number,
): SaveWarning | null {
  const shared = location.sharedUse && location.sharedUse.count > 1 ? location.sharedUse : null
  if (shared) {
    const places = `${shared.count}${shared.truncated || shared.partial ? ' or more' : ''} places`
    const page = instances > 1 ? ` This page alone shows ${instances} of them.` : ''
    return {
      notice: `This edit changes every ${shared.component}. It is rendered in ${places} in your code, and the change goes into ${location.file}.${page}`,
      confirm: `Saving changes every ${shared.component} (${places}), not just this one. Press Save again to go ahead, or ask your agent below to change only this use.`,
      saveLabel: `Save to every ${shared.component}`,
    }
  }
  if (instances > 1) {
    return {
      notice: `This line renders ${instances} elements on this page${location.component ? ` (in ${location.component})` : ''}. Saving changes all of them.`,
      confirm: `Saving changes all ${instances} elements rendered from ${location.file}:${location.line}. Press Save again to go ahead.`,
      saveLabel: `Save to all ${instances}`,
    }
  }
  return null
}
