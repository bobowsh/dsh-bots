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
 * - the hold retains the Session's `conversation` facet, which DSH 0.3
 *   requires before it assembles the conversation's rows at all (issue #155);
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
    // DSH 0.3 assembles a Session's conversation only while some reference retains the
    // `conversation` facet (ui-conversation assembly.ts: a binding follows its event source
    // only then, and publishes an empty result otherwise). Without it the embedded view shows
    // the live status line and 「加载更早」 over an empty transcript. Older hosts ignore the
    // option, so passing it keeps the same hold there.
    reference = sessions.retain(sessionId, { source, facets: { conversation: true } });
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
