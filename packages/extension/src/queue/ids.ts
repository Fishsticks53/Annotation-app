// ULIDs for annotations and queue operations. The extension makes the id
// before the first send, so a retry after a dropped connection carries the
// same id and the helper treats it as the same annotation (spec: Annotation
// queue and persistence). Kept free of chrome.* APIs for tests.

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** A 26-character ULID: 48 bits of milliseconds, then 80 random bits, in Crockford base32. */
export function ulid(now: number = Date.now(), random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
  let time = ''
  let ms = Math.max(0, Math.floor(now))
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[ms % 32]! + time
    ms = Math.floor(ms / 32)
  }
  const bytes = random(new Uint8Array(16))
  let rest = ''
  for (let i = 0; i < 16; i++) rest += CROCKFORD[bytes[i]! % 32]
  return time + rest
}

export function newAnnotationId(now?: number): string {
  return `ann_${ulid(now)}`
}

export function newOpId(now?: number): string {
  return `op_${ulid(now)}`
}

export const ANNOTATION_ID = /^ann_[0-9A-HJKMNP-TV-Z]{26}$/
