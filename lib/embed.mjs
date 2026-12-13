/**
 * The reference lifecycle behind a task page's embedded Conversation view (issue #41).
 *
 * The task page shows its Session with Harness's own Conversation components
 * (`conversation.content`). To do that it has to hold a SessionReference for as
 * long as the view is on screen: `retain` when it opens, `release` when it
 * closes. That hold is the one thing that leaks if it is wrong — a released
 * Session stays open, an un-released one closes under the user — so the rules
 * live here, outside React, and both the client and its tests use them.
 *
 * The rules:
 * - a hold is **idempotent on release**: the second call does nothing (a
 *   double unmount, a StrictMode double-effect, a host that calls cleanup
 *   twice, all release once);
 * - a failed `retain` never throws at the caller: it comes back as `ok: false`
 *   with a reason, and the release is a no-op (the page then falls back to its
 *   step timeline);
 * - `describe()` answers who holds the Session (`retainedBy`) for diagnostics,
 *   without depending on the hold still being live.
 *
 * The client bundle cannot import a Node module, so `client.js` carries an
 * identical copy between its `embed-core` markers; `test/embed.test.mjs` checks
 * that the two texts and both behaviours agree.
 *
 * @module @kadaliao/dsh-bots/lib/embed
 */

// >>> embed-core
/** The `source` an embedded task view retains its Session under (`retainedBy` shows it beside mainView). */
const EMBED_SOURCE = 'botsTaskView';

/**
 * Retain one Session for an embedded view.
 * @param {{ retain?: Function, retainInfo?: Function } | null} sessions - the Client Session Controller.
 * @param {string} sessionId - the Session the view shows.
 * @param {string} [source] - the `retainedBy` label this hold counts under.
 * @returns {{ ok: boolean, reason: string, message: string, reference: object | null,
 *   release: () => boolean, describe: () => { count: number, by: Record<string, number> } | null }}
 */
function embedSession(sessions, sessionId, source = EMBED_SOURCE) {
  const noop = () => false;
  const nothing = () => null;
  const fail = (reason, message) => ({ ok: false, reason, message: message ?? '', reference: null, release: noop, describe: nothing });
  if (typeof sessionId !== 'string' || sessionId === '') return fail('no-session');
  if (!sessions || typeof sessions.retain !== 'function') return fail('unavailable');
  let reference;
  try {
    reference = sessions.retain(sessionId, { source });
  } catch (error) {
    return fail('retain-failed', String((error && error.message) || error || ''));
  }
  let released = false;
  return {
    ok: true,
    reason: '',
    message: '',
    reference,
    /** Let the Session go; a second call does nothing and answers false. */
    release() {
      if (released) return false;
      released = true;
      try {
        reference.release();
      } catch {
        // The Session scope is already gone.
      }
      return true;
    },
    /** Who holds the Session now, or null when the host cannot say. */
    describe() {
      try {
        const snapshot = sessions.retainInfo(sessionId).getSnapshot();
        if (!snapshot) return null;
        return { count: Number(snapshot.referenceCount) || 0, by: { ...(snapshot.retainedBy ?? {}) } };
      } catch {
        return null;
      }
    },
  };
}
// <<< embed-core

export { EMBED_SOURCE, embedSession };
