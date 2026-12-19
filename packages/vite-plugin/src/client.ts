/**
 * Source of a small dev-only script that logs the source location of the
 * element under the pointer on Alt+click (Option+click on macOS). It is a
 * stand-in until the extension's picker lands in milestone 3.
 *
 * The click is swallowed so Alt+click on a link or button only logs.
 */
export function altClickLoggerSource(attribute: string): string {
  const attr = JSON.stringify(attribute)
  return `
const attr = ${attr};
const selector = '[' + CSS.escape(attr) + ']';
addEventListener('click', (event) => {
  if (!event.altKey || event.button !== 0) return;
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const stamped = target.closest(selector);
  const tag = '<' + target.tagName.toLowerCase() + '>';
  if (!stamped) {
    console.warn('[annotate] ' + tag + ' has no source location (not rendered from a stamped JSX file)', target);
    return;
  }
  const where = stamped.getAttribute(attr);
  const note = stamped === target ? '' : ' (nearest stamped ancestor <' + stamped.tagName.toLowerCase() + '>)';
  console.log('[annotate] ' + tag + ' ' + where + note, target);
}, { capture: true });
`.trim()
}
