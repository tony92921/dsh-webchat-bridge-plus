/**
 * The one way this plugin scrolls the website's own conversation list.
 *
 * It runs inside the guest page (stringified by the scripts that use it), so it
 * must stay self-contained and use only the page's own DOM. Shared on purpose:
 *
 *  - the history reader calls it for an explicit "load more" (the sidebar's
 *    bottom-reach and the end row both end up here), and
 *  - the delete/pin reader calls it when the row it was asked to act on is older
 *    than the first batch the site rendered after opening the conversation.
 *
 * Those two must be the same gesture. A second, separately written scrolling loop
 * is how the row-action fix drifted from the path that was already proven to make
 * the site deliver its next batch.
 *
 * The site fetches more only when its list scrolls through a *transition* towards
 * the end. A list already sitting at the end needs a step back first, otherwise
 * writing the same offset again is not a scroll and nothing is requested. The
 * deepest overflowing descendant is the real scroller; the list container may
 * only wrap it.
 * @param root - the website's conversation-list container.
 * @param reachRounds - how many reach gestures to perform for this request.
 */
export function advanceWebsiteList(root: HTMLElement, reachRounds: number): void {
  let best = root
  let room = root.scrollHeight - root.clientHeight
  for (const node of Array.from(root.querySelectorAll<HTMLElement>('*'))) {
    const inner = node.scrollHeight - node.clientHeight
    if (node.clientHeight > 0 && inner > room + 8) { best = node; room = inner }
  }
  const box = best
  for (let round = 0; round < reachRounds; round++) {
    const left = box.scrollHeight - box.scrollTop - box.clientHeight
    if (left < 8) {
      box.scrollTop = Math.max(0, box.scrollTop - 400)
      box.dispatchEvent(new Event('scroll'))
    }
    box.scrollTop = box.scrollHeight
    box.dispatchEvent(new Event('scroll'))
  }
}
