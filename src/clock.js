// Timing of the reconnect loop and the liveness ping, in a module of its own so tests can change it.
export const clock = {
  /** call fn after ms; returns a function that cancels it. kind: 'backoff', 'ping', 'deadline' or 'future' (for tests) */
  timer (ms, fn, kind) { const t = setTimeout(fn, ms); return () => clearTimeout(t) },
  /** ping the node this often ... */
  pingMs: 15000,
  /** ... and count it gone if no answer comes within this */
  pingWaitMs: 10000,
  /** join() waits this long for the node to say what we wrote last, then goes on without it */
  lookupMs: 10000,
  /** one reconnect attempt (dial, membership, subscription) gets this long, then it is abandoned */
  attemptMs: 30000,
  /** the node's gossip stream to us ended and no new one came for this long: the node dropped us; reconnect */
  gossipLostMs: 20000,
  /** nothing from the node on our topic for this long: send SUBSCRIBE again (checked at each ping) */
  resubscribeMs: 30000,
  /** a replacement for our gossip stream to the node ended within this long: the node keeps refusing it; reconnect */
  outLostMs: 30000
}
