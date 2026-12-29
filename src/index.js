// entmoot-lite: join an Entmoot group from a browser over libp2p WebRTC-direct.
//   const g = await join({ addr, groupId, key, invite })
//   g.on('world/#', (msg) => ...); await g.publish('world/chat', 'hi'); await g.history('world/chat', 20); g.close()
//   feed mode, for large groups: join({ ..., feed: ['world/+'] }); g.feed([...]); await g.recent(['world/#'], 64)
import { edPublic, edSign, random, sha256 } from './crypto.js'
import { dial, peerIdBytes } from './webrtc.js'
import { pb, unpb } from './pb.js'
import { sign, verify, memberId, pubsubTopic, match, validTopic, validPattern } from './entmoot.js'
import { b58, b64, cat, dec, enc, hex, lp, unb64 } from './util.js'
import { clock } from './clock.js'

export { verify, match }
const MESHSUB = '/meshsub/1.1.0'
const PUBSUB_SIG = enc('libp2p-pubsub:')
const HISTORY = '/entmoot/history/2'
/**
 * Feed mode: instead of subscribing to the whole group's gossip, the client asks the node over FEED for
 * the live messages matching its patterns (at most MAX_PATTERNS), and fills gaps with history mode
 * "recent" (at most RECENT_MAX messages per request).
 */
const FEED = '/entmoot/feed/1'
const MAX_PATTERNS = 64
const RECENT_MAX = 256
const checkPatterns = (p) => {
  if (!Array.isArray(p) || p.length > MAX_PATTERNS || !p.every(validPattern)) throw Error('topic patterns: an array of at most 64 valid patterns')
  return [...p]
}
/** whether one of message m's topics matches one of the patterns */
const fits = (m, p) => Array.isArray(m?.topics) && m.topics.some((t) => p.some((q) => match(q, t)))
/** waits before reconnect attempts 1, 2, 3, 4, then every 30 s */
const RETRY_MS = [1000, 2000, 5000, 10000, 30000]
/** after a reconnect, stored messages this long before the drop are checked for ones we missed */
const CATCH_UP_MS = 30000
// How far ahead of its own clock a node accepts a message (Go: MaxMessageFutureSkew). We only know our clock:
// if that is this far behind the node's, our messages after a join are still dated before it.
const FUTURE_MS = 120000
// How far past the present a message may be dated to follow our previous one (Go: maxOrderLead). One further
// ahead was dated by a clock since corrected, and following it would near the date nodes refuse.
const ORDER_MS = 5000
/**
 * Liveness: ICE alone doesn't notice a restarted node (the new process answers ICE checks on the same
 * port, but the DTLS/SCTP session is gone and nothing arrives). So every clock.pingMs (15 s) we open a
 * stream and libp2p-ping the node; no answer within clock.pingWaitMs (10 s) means the connection is dead.
 */
const PING = '/ipfs/ping/1.0.0'
const offline = () => Object.assign(Error('not connected to the node (reconnecting)'), { code: 'offline' })
const closedError = () => Object.assign(Error('closed'), { code: 'closed' })
/**
 * One key is one connection on the node: a second page (tab, agent) with the same key closes the first
 * one's connection, so two such pages that both reconnect would knock each other off forever. A connection
 * that drops within SHORT_MS of being made counts as short; CONTENDED_AFTER short drops within
 * CONTENDED_WINDOW_MS look like that fight. It is not proof (a flaky network looks the same), so the client
 * keeps reconnecting, only slower (CONTENDED_RETRY_MS), and reports code 'contended' once. A connection that
 * then lasts SHORT_MS ends it.
 */
const SHORT_MS = 30000
/**
 * Positive evidence of another session, same browser only: every connection announces itself on a
 * BroadcastChannel named from a hash of the PUBLIC key; a page that hears another session of its key stops
 * for good (code 'replaced'). Pages only hear each other within one origin: an inscription opened top-level
 * (e.g. on ordinals.com) shares that origin with other tabs of the site; in ord's sandboxed iframe the origin
 * is opaque and every page is alone, so there only the 'contended' hint applies.
 */
const SESSION_TOPIC = 'entmoot-lite/session/v1\0'
const CONTENDED_WINDOW_MS = 60000
const CONTENDED_AFTER = 3
const CONTENDED_RETRY_MS = [60000, 300000]

/**
 * @param {object} o
 * @param {string} o.addr     node multiaddr /ip4|ip6|dns4|dns6/../udp/../webrtc-direct/certhash/../p2p/.. (for names see parseAddr)
 * @param {string} o.groupId  base64 group id
 * @param {Uint8Array|string} o.key  32-byte Ed25519 seed (or base64 of it); never stored
 * @param {object} [o.invite] target-bound invite (BootstrapCapability JSON) for this key
 * @param {(e: Error) => void} [o.onerror] errors while processing live traffic (a throwing
 *   on() handler, a failure inside the client); the connection keeps running. Default console.error.
 * @param {() => void} [o.onreconnect] called after the connection to the node dropped and was
 *   made again (and the messages missed in between were delivered)
 * @param {true|string[]} [o.feed] feed mode: receive only the live messages matching these topic patterns
 *   (or the ones later given to g.feed()), rather than the whole group's gossip
 * @param {(n: number) => void} [o.ondropped] feed mode: the node dropped n queued messages because we read
 *   too slowly; the client then fetches the newest matching messages and delivers the missing ones late
 */
export async function join ({ addr, groupId, key, invite, timeout, onerror = (e) => console.error('entmoot-lite:', e), onreconnect, feed, ondropped }) {
  const seed = typeof key === 'string' ? unb64(key) : key
  const pub = await edPublic(seed)
  const me = { entmoot_pubkey: b64(pub), member_id: await memberId(pub), peer_id: b58(peerIdBytes(pub)) }
  const topic = await pubsubTopic(groupId)
  const subs = []; const seen = new Set(); let out
  const delivered = new Set() // Entmoot ids delivered to on() or published by us: each message once
  const feedMode = feed !== undefined && feed !== false
  let patterns = []
  // when each current pattern was first asked for: older stored messages are history, not missed live ones
  let patternSince = new Map()
  const setPatterns = (p) => {
    const now = Date.now()
    patternSince = new Map(p.map((q) => [q, patternSince.get(q) ?? now]))
    patterns = p
  }
  if (feedMode && feed !== true) setPatterns(checkPatterns(feed))
  let refilling = false; let refillAgain = false
  let feedNow = null // the current feed: { c: its connection, st: its stream once open }
  let seq = BigInt(Date.now()) * 1000000n
  let conn; let r; let closing = false; let joinedAt = 0
  let joinDated = 0 // the date of our join, if it is ahead of our clock (which then runs behind)
  const dates = new Set() // the dates of our messages, as far as we know
  let attemptCtl = null // aborts the connection attempt in progress (its dial and its connection)
  let contended = false // the drops look like another session with this key (see CONTENDED_AFTER)
  let stopped = null // set (code 'replaced') once another page of this browser took the key over
  // This page's session: a random id and when it started. Of two sessions of one key, the one that started
  // later (ties: the larger id) is the newer one, and only an announcement of a newer session stops a page.
  // So a takeover always favours the newer tab, and an older tab reconnecting can't stop the newer one.
  const session = hex(random(16))
  const started = Date.now()
  let established = false // this session has been connected at least once
  const newer = (d) => typeof d?.session === 'string' && d.session !== session && Number.isFinite(d.started) &&
    (d.started > started || (d.started === started && d.session > session))
  let channel = null
  try {
    if (typeof BroadcastChannel === 'function') {
      channel = new BroadcastChannel('entmoot-lite-' + hex(await sha256(cat(enc(SESSION_TOPIC), pub))).slice(0, 32))
      // honoured while connected, in backoff or mid-attempt: replaced() cancels the waits and the attempt
      channel.onmessage = (e) => { if (established && newer(e.data)) replaced() }
    }
  } catch { channel = null } // no BroadcastChannel (or blocked in this context): only the 'contended' hint
  const announce = () => { try { channel?.postMessage({ session, started, at: Date.now() }) } catch {} }
  let contendedTries = 0 // reconnect attempts since it looked contended: 60 s before the first, then 5 min
  const shortDrops = []
  // Every wait (backoff, ping interval, ping and attempt deadlines) is cancelled by close().
  const waits = new Set()
  /** resolves true after ms, or false at once when close() runs or .cancel() ends it early */
  const wait = (ms, kind) => {
    let stop
    const p = new Promise((resolve) => {
      const cancel = clock.timer(ms, () => { waits.delete(stop); resolve(true) }, kind)
      stop = () => { cancel(); waits.delete(stop); resolve(false) }
      waits.add(stop)
    })
    p.cancel = stop
    return p
  }

  const deliver = (m) => {
    if (delivered.has(m.id)) return
    delivered.add(m.id)
    for (const [p, fn] of subs) if (m.topics?.some((t) => match(p, t))) try { fn(m) } catch (e) { onerror(e) }
  }
  const accept = async (m) => { if (m?.group_id === groupId && await verify(m)) deliver(decode(m)) }
  const emit = async (data) => {
    const mid = hex(await sha256(cat(enc('entmoot/pubsub-envelope/v2\0'), data)))
    if (seen.has(mid)) return
    seen.add(mid)
    let m
    try { m = JSON.parse(dec(data)) } catch { return }
    await accept(m)
  }
  /** one RPC from the node on connection `c`'s gossip stream */
  const onRpc = async (b, c) => {
    const r = unpb(b)
    // The node announces its subscriptions each time it (re)adds us as a gossipsub peer. That also happens
    // when an older connection with our peer id (the same key on a page that went away) finally dies:
    // the node then drops the subscription we sent on this connection, so send it again. Changes to the
    // node's other topics (other groups) don't trigger it.
    if (out && !feedMode && (r[1] || []).some((s) => { const u = unpb(s); return u[1]?.[0] && dec(u[2]?.[0] || []) === topic })) subscribe()
    for (const raw of r[2] || []) { const m = unpb(raw); if (dec(m[4]?.[0] || []) === topic) { c.topicAt = Date.now(); if (m[2]) await emit(m[2][0]) } }
    // answer gossip (IHAVE) with IWANT for messages not seen yet
    const want = []
    for (const control of r[3] || []) {
      for (const ih of unpb(control)[1] || []) {
        const u = unpb(ih)
        if (dec(u[1]?.[0] || []) === topic) c.topicAt = Date.now()
        for (const id of u[2] || []) if (!seen.has(hex(id))) want.push(id)
      }
    }
    if (want.length) send([[3, pb([[2, pb([[1, want]])]])]])
  }
  const send = (fields) => out?.write(lp(pb(fields)))
  // conn.topicAt: when the node last sent anything on our topic on this connection (a message or an IHAVE),
  // or we last subscribed on it. GRAFT only with the first SUBSCRIBE and the node's announcement: one inside
  // the backoff of a PRUNE would renew that backoff.
  const subscribe = (graft = true) => {
    conn.topicAt = Date.now()
    send([[1, pb([[1, true], [2, topic]])], ...(graft ? [[3, pb([[3, pb([[1, topic]])]])]] : [])])
  }
  const handlers = {
    // identify: tell the node we speak gossipsub, or it never adds us as a pubsub peer
    '/ipfs/id/1.0.0': (st) => { st.write(lp(pb([[1, pb([[1, 1], [2, pub]])], [3, ['/ipfs/id/1.0.0', MESHSUB]], [5, 'ipfs/0.1.0'], [6, 'entmoot-lite/0.1']]))); st.end() },
    // one bad RPC (or a bug) must not end live delivery silently: report it and keep reading
    [MESHSUB]: async (st, c) => {
      c.gossipIn = (c.gossipIn || 0) + 1
      if (c.gossipWait) { c.gossipWait.cancel(); c.gossipWait = null } // the node is writing to us again
      try {
        for (;;) { const b = await st.lp(); try { await onRpc(b, c) } catch (e) { onerror(e) } }
      } finally { c.gossipIn--; watchGossip(c) }
    }
  }

  // Entmoot sync protocols: one JSON line, half-close, one JSON reply. Errors carry the reply.
  // `signal`: see conn.stream.
  const rpcOn = async (c, proto, req, signal) => {
    if (!c) throw offline()
    const st = await c.stream(proto, enc(JSON.stringify({ request_id: b64(random(9)), group_id: groupId, ...req }) + '\n'), signal)
    st.end()
    const r = JSON.parse(dec(await st.all()))
    if (r.error) throw Object.assign(Error(`${proto}: ${r.error}${r.reason ? ' (' + r.reason + ')' : ''}`), { res: r })
    return r
  }
  const rpc = (proto, req) => rpcOn(conn, proto, req)

  // ---- feed mode ---------------------------------------------------------------------------------
  const feedLine = () => enc(JSON.stringify({ version: 1, group_id: groupId, topics: patterns }) + '\n')
  /** follow `patterns` on connection c over FEED until the stream or the connection ends */
  const openFeed = async (c) => {
    if (!patterns.length || feedNow?.c === c) return
    const f = feedNow = { c }
    let st
    try {
      const sent = patterns
      st = await c.stream(FEED, feedLine())
      if (c !== conn || feedNow !== f) return
      f.st = st
      if (sent !== patterns) st.write(feedLine()) // g.feed() was called while the stream opened
      for (;;) {
        const line = await st.line()
        // only an error frame or the stream's end stops the feed; one bad line is reported and skipped
        let fr
        try { fr = JSON.parse(dec(line)) } catch (e) { onerror(e); continue }
        if (fr?.error) throw Error(FEED + ': ' + fr.error)
        try {
          if (fits(fr?.message, patterns)) await accept(fr.message)
          else if (fr?.dropped > 0) refill(fr.dropped)
        } catch (e) { onerror(e) }
      }
    } catch (e) {
      // the connection's end is reported (and the feed reopened) by the reconnect; g.feed([]) is no error
      if (feedNow === f && c === conn && !closing) onerror(e)
    } finally {
      st?.close()
      if (feedNow === f) feedNow = null
    }
  }
  /**
   * deliver (late) the newest stored messages matching the patterns that we never got, from since on, and
   * none older than the pattern that asked for it (the earliest such pattern, if several match)
   */
  const lateFromRecent = async (since = -Infinity) => {
    for (const m of await recent(patterns, RECENT_MAX)) {
      const asked = Math.min(...patterns.filter((q) => fits(m, [q])).map((q) => patternSince.get(q)))
      if (m.timestamp >= Math.max(since, asked)) deliver({ ...m, late: true })
    }
  }
  /** the node dropped n feed messages: deliver the ones we missed, one fetch at a time (a burst makes one more) */
  const refill = async (n) => {
    if (ondropped) try { ondropped(n) } catch (e) { onerror(e) }
    if (refilling) { refillAgain = true; return }
    refilling = true
    do {
      refillAgain = false
      try { await lateFromRecent() } catch (e) { onerror(e) }
    } while (refillAgain && !closing)
    refilling = false
  }
  /** newest n (1 to 256) verified stored messages matching any of the patterns, oldest first (history mode "recent") */
  const recent = async (p, n = 64) => {
    p = checkPatterns(p)
    if (!p.length) return []
    n = Math.min(RECENT_MAX, Math.max(1, Math.trunc(n) || 1))
    const res = await rpc(HISTORY, { version: 2, mode: 'recent', topics: p, limit: n })
    const got = []
    for (const m of res.messages || []) if (m?.group_id === groupId && fits(m, p) && await verify(m)) got.push(decode(m))
    // .more (not enumerable): the node stopped looking before it had n (a bounded search on a large group,
    // or its size cap), so older matches may exist
    return Object.defineProperty(got.sort((a, b) => a.timestamp - b.timestamp).slice(-n), 'more', { value: !!res.has_more })
  }
  /** the whole /entmoot/membership/1 answer: checkpoint and record pages walked to completion */
  const roster = async (c, capability) => {
    const cps = new Map(); const recs = new Map(); let r = {}
    do {
      const last = [...cps.values()].at(-1); const before = cps.size + recs.size
      r = await rpcOn(c, '/entmoot/membership/1', {
        version: 1, capability, limit: 512, have_sequence: last?.sequence || undefined, have_checkpoint: last?.id, after_timestamp: r.next_timestamp, after_id: r.next_id
      })
      for (const c of r.checkpoints || []) cps.set(c.id, c)
      for (const x of r.records || []) recs.set(x.id, x)
      if (!r.complete && cps.size + recs.size === before) throw Error('membership: paging made no progress')
    } while (!r.complete)
    return { ...r, checkpoints: [...cps.values()], records: [...recs.values()] }
  }
  /**
   * The canonical head and our standing, without the roster, which grows with every member ever (an open
   * group with a fresh key per visit gains one per visit) while this runs on every connect. A sequence past
   * any checkpoint means no checkpoint comes back; the cursor sends only records dated after `after`.
   * With `head` (the canonical id of a previous answer) the node reads only the records after it; without
   * one (a joiner) the ask takes Go handleMembership's "checkpoint we do not hold, at or beyond our own
   * sequence" branch, which walks the retained window to send none of it.
   */
  const standing = (c, { capability, head, after = Number.MAX_SAFE_INTEGER } = {}) => rpcOn(c, '/entmoot/membership/1', {
    version: 1, capability, have_checkpoint: head, have_sequence: Number.MAX_SAFE_INTEGER, after_timestamp: after
  })
  // Whether we are a member is the node's own Go roster projection (joins, rekeys, removals,
  // bans): it serves membership to a member's key without a capability, and to no one else.
  // The records dated after now tell a page that joined earlier with this key when that was.
  // Throws the node's answer when it does not count us: see refused().
  const asMember = async (c) => {
    const m = await standing(c, { head: r?.canonical, after: Date.now() })
    for (const x of m.records || []) if (x.kind === 'join' && x.subject?.member_id === me.member_id) joinDated = Math.max(joinDated, x.timestamp)
    return m
  }
  const refused = (e) => /unauthorized|not_member/.test(e.res?.error)
  // The node keeps every record it does not refuse and projects them in timestamp order, so a join lands
  // after every record it holds (as the node's own writer does: membership/group.go), or it could sort before a
  // removal, a revocation or another join on the same invite; and after the canonical checkpoint, which
  // refuses records dated at or before it. `held` is the whole roster, or only the records dated after now.
  const joinFloor = (held) => {
    const cp = held.checkpoints?.find((x) => x.id === held.canonical)
    return Math.max(Date.now(), (cp?.timestamp || 0) + 1, ...(held.records || []).map((x) => x.timestamp + 1))
  }
  /** the earliest date for a message written now: not before our join, unless nodes may refuse that date */
  const present = (now) => joinDated - now < FUTURE_MS ? Math.max(now, joinDated) : now
  /**
   * the date for our next message: after our newest one that is less than ORDER_MS past the present (unless
   * nodes may refuse that date), and one no message of ours has: two of one date have no order, and with the
   * same content they are one message. Stepping past those can reach a date nodes may refuse: see publish().
   */
  const nextDate = () => {
    const now = Date.now(); const from = present(now)
    let at = from
    for (const d of dates) if (d >= at && d - from < ORDER_MS && d + 1 - now < FUTURE_MS) at = d + 1
    while (dates.has(at)) at++
    dates.add(at)
    return at
  }
  /**
   * note the dates of our stored messages. Not verified, which takes seconds for a full answer on a slow device:
   * false ones could only move our next date by ORDER_MS and 1 ms for each.
   */
  const noteDates = async (c, signal) => {
    const { messages = [] } = await rpcOn(c, HISTORY, { version: 2, mode: 'recent', topics: ['#'], limit: RECENT_MAX }, signal)
    for (const m of messages) if (m?.group_id === groupId && m.author?.member_id === me.member_id && Number.isSafeInteger(m.timestamp)) dates.add(m.timestamp)
  }
  const pushJoin = async (c, timestamp) => {
    const record = await sign('membership-record/v3', {
      version: 3, group_id: groupId, kind: 'join', actor: me, subject: me, invite, invite_nonce: Array(32).fill(0), timestamp
    }, seed)
    await rpcOn(c, '/entmoot/membership-push/1', { version: 1, capability: invite, record })
    joinDated = timestamp
  }

  /**
   * dial, become (or confirm we are) a member, subscribe; the invite is used only by the first connection.
   * `ctl` (AbortController) owns the attempt: aborting it (close(), or the attempt deadline) closes the
   * RTCPeerConnection at once, during the dial or after it, and the connection is only committed if it
   * was not aborted. `dialMs` caps the dial.
   */
  const connect = async (first, ctl, dialMs = timeout) => {
    attemptCtl = ctl
    const c = await dial(addr, seed, pub, handlers, dialMs, ctl.signal)
    const abort = () => c.close()
    ctl.signal.addEventListener('abort', abort, { once: true })
    try {
      if (ctl.signal.aborted) throw ctl.signal.reason
      let m
      try { m = await asMember(c) } catch (e) {
        // On a reconnect only 'not_member' says that we were removed, which ends the reconnecting: a node that is
        // starting answers a member 'unauthorized' too, so that is tried again.
        if (!first && e.res?.error === 'not_member') throw Object.assign(Error('no longer a member of this group', { cause: e }), { fatal: true })
        if (!first || !refused(e)) throw e
      }
      if (!m) {
        if (!invite) throw Error('not a member of this group and no invite given')
        // Records dated before now are below it already: only those after now (clocks ahead of ours) are asked
        // for, the whole roster only when they overflow a page. The checkpoint comes only with the roster, so a
        // refusal for the checkpoint covering it (our clock behind the node's) is possible; nodes tell it apart
        // only in prose, and before v1.5.95 not at all: so after any refused push, try once more dated after the
        // whole roster. The first refusal is the one reported if the roster cannot be read.
        const ahead = await standing(c, { capability: invite, after: Date.now() })
        const held = ahead.complete ? ahead : await roster(c, invite)
        try {
          await pushJoin(c, joinFloor(held))
        } catch (e) {
          if (!e.res) throw e
          await pushJoin(c, joinFloor(await roster(c, invite).catch(() => { throw e })))
        }
        try { m = await asMember(c) } catch (e) { throw refused(e) ? Error('join record not applied by the node', { cause: e }) : e }
      } else if (first && present(Date.now()) > Date.now()) {
        // Our clock is behind our join, and an earlier page may have written with this key since: go on after its
        // newest message, or the same words would get the same date and be the same message. Before we subscribe,
        // as the page has no g to receive messages with yet; and not for long, as we can do without.
        const lookup = new AbortController()
        const deadline = wait(clock.lookupMs, 'deadline')
        deadline.then((over) => over && lookup.abort(Error('the node did not say in time what we wrote last')))
        try { await noteDates(c, lookup.signal) } catch (e) { onerror(e) } finally { deadline.cancel() }
      }
      // GossipSub: subscribe only now that we are on the roster (the node drops non-member SUBSCRIBEs).
      // In feed mode the stream only carries our messages out: the feed brings the ones we want.
      const o = await c.stream(MESHSUB)
      if (ctl.signal.aborted) throw ctl.signal.reason
      ctl.signal.removeEventListener('abort', abort)
      conn = c; out = o; r = m
      watchOut(c, o)
      c.at = c.topicAt = Date.now()
      watchGossip(c) // a gossip stream that already came and went during the attempt is watched from now on
      established = true
      announce()
      if (feedMode) openFeed(c); else subscribe()
      c.closed.then(() => dropped(c))
      keepalive(c)
      return c
    } catch (e) {
      c.close()
      throw e
    } finally {
      if (attemptCtl === ctl) attemptCtl = null
    }
  }

  // ---- losing the node and finding it again ------------------------------------------------------
  /**
   * Our gossip stream to the node (`out`) carries our SUBSCRIBE and publishes, and the node never writes on it.
   * When it ends (the node reset it), go-libp2p-pubsub drops our subscription with it, and what we write next
   * goes nowhere, while the connection and the node's own stream to us stay up. So open a new one and
   * subscribe on it; a replacement that ends within clock.outLostMs means the node keeps refusing it: connect
   * again. Reported only once the new stream is open on a connection still current: the streams of a
   * connection that is going away fail too, sometimes before its end is seen, and that is a reconnect.
   */
  const watchOut = (c, o, replacement = false) => {
    const at = Date.now()
    o.failed.then(async (e) => {
      if (c !== conn || closing || out !== o) return
      out = null // publish rejects offline until the new stream is up
      if (replacement && Date.now() - at < clock.outLostMs) return dropped(c)
      let o2
      try { o2 = await c.stream(MESHSUB) } catch { return dropped(c) }
      if (c !== conn || closing) return o2.close()
      out = o2
      watchOut(c, o2, true)
      if (!feedMode) subscribe()
      // last: the user callback may call close() or publish
      // cause: the stream's error (Stream.err), which tells a reset by the node from a channel closed without one
      onerror(Object.assign(Error(`our gossip stream to the node ended (${e.message}); opened a new one`), { code: 'subscription_lost', cause: e }))
    })
  }
  /**
   * The node writes gossip to us on one stream it opens. When that stream dies it opens another, but
   * go-libp2p-pubsub drops a peer for good, while its connection stays up, once opening that stream fails
   * (or after 4 retries within 10 min). Pings still pass, so nothing else would notice: we would stay
   * connected and get no live messages, and the node would forget our subscription. So once the node's
   * gossip stream has ended and none follows within clock.gossipLostMs, the connection is made again.
   * Only while the node has opened one (gossipIn undefined: not yet, so not lost). Not in feed mode: live
   * messages come over the feed there, and the node still takes our publishes from a peer it dropped.
   */
  const watchGossip = (c) => {
    if (feedMode || c.gossipIn !== 0 || c.gossipWait || c !== conn || closing) return
    c.gossipWait = wait(clock.gossipLostMs, 'deadline')
    c.gossipWait.then((expired) => {
      if (!expired) return // a new gossip stream came, or close()
      c.gossipWait = null
      if (c !== conn || closing) return
      onerror(Object.assign(Error('the node stopped sending gossip on this connection; reconnecting'), { code: 'gossip_lost' }))
      dropped(c)
    })
  }
  const keepalive = async (c) => {
    while (c === conn && !closing) {
      await wait(clock.pingMs, 'ping')
      if (c !== conn || closing) return
      const ping = random(32)
      const pong = (async () => {
        let st
        try {
          st = await c.stream(PING, ping)
          return hex(await st.read(32)) === hex(ping)
        } catch (e) {
          return /protocol refused/.test(e.message) // a node without ping still answered
        } finally { st?.close() }
      })()
      const deadline = wait(clock.pingWaitMs, 'deadline')
      const alive = await Promise.race([pong, deadline.then(() => false)])
      deadline.cancel()
      if (closing) return
      if (!alive && c === conn) { onerror(Error('the node stopped answering; reconnecting')); dropped(c) }
      // A node that lost or never took our SUBSCRIBE sends nothing on the topic and nothing says so: a
      // subscribed peer gets messages or IHAVEs on an active topic. So after clock.resubscribeMs without
      // either, subscribe again (without GRAFT): the node ignores a repeated SUBSCRIBE, and an idle group
      // costs one small RPC per wait.
      else if (c === conn && !feedMode && Date.now() - c.topicAt >= clock.resubscribeMs) subscribe(false)
    }
  }
  const dropped = async (c) => {
    if (c !== conn || closing) return
    const at = Date.now()
    conn = null; out = null
    c.close()
    if (at - c.at >= SHORT_MS) { shortDrops.length = 0; contended = false; contendedTries = 0 } else shortDrops.push(at)
    while (shortDrops.length && shortDrops[0] < at - CONTENDED_WINDOW_MS) shortDrops.shift()
    if (shortDrops.length >= CONTENDED_AFTER && !contended) {
      contended = true
      onerror(Object.assign(Error('this key keeps losing its connection right after connecting: it may be open in another tab or agent'), { code: 'contended' }))
    }
    for (let i = 0; ; i++) {
      if (closing) return // a user callback (onerror) may have called close()
      await wait(contended ? CONTENDED_RETRY_MS[Math.min(contendedTries++, CONTENDED_RETRY_MS.length - 1)] : RETRY_MS[Math.min(i, RETRY_MS.length - 1)], 'backoff')
      if (closing) return
      // one deadline for the whole attempt (dial included): a node that accepts the connection but never
      // answers the membership request (or the subscription) must not stop the reconnecting. On expiry the
      // attempt is aborted, which closes its RTCPeerConnection before the next attempt dials.
      const ctl = new AbortController()
      const deadline = wait(clock.attemptMs, 'deadline')
      const done = connect(false, ctl, Math.min(timeout ?? clock.attemptMs, clock.attemptMs))
      const result = await Promise.race([done.then(() => 'ok', (e) => e), deadline.then(() => 'timeout')])
      deadline.cancel()
      if (result === 'timeout') ctl.abort(Error('reconnect attempt timed out'))
      if (closing) return
      if (result === 'ok') break
      const e = result === 'timeout' ? Error('timed out after ' + clock.attemptMs + ' ms') : result
      if (e.fatal) return onerror(e)
      onerror(Object.assign(Error('reconnect attempt ' + (i + 1) + ' failed: ' + e.message), { cause: e }))
    }
    // stored messages from around the drop on that we never got live
    try { await catchUp(Math.max(joinedAt, at - CATCH_UP_MS)) } catch (e) { onerror(e) }
    if (!closing && onreconnect) try { onreconnect() } catch (e) { onerror(e) }
  }
  /** deliver (late) every stored message since `since` that was never delivered, oldest first */
  const catchUp = async (since) => {
    if (feedMode) return lateFromRecent(since)
    const ids = await listIds()
    const got = []
    const wanted = (m) => m.timestamp >= since && !delivered.has(m.id) && subs.some(([p]) => m.topics?.some((t) => match(p, t)))
    // batches come newest first; stop at the first batch that reaches back past `since`
    for await (const { kept, oldest } of bodies(ids, wanted)) {
      got.push(...kept)
      if (oldest < since) break
    }
    for (const m of got.sort((a, b) => a.timestamp - b.timestamp)) deliver({ ...m, late: true })
  }

  /** message ids of the group's stored history, oldest first (whole list; see README limits) */
  const listIds = async () => {
    let ids = []; let req = {}
    for (let retries = 0; ;) {
      let page
      try {
        page = await rpc(HISTORY, { version: 2, mode: 'list', limit: 1024, ...req })
      } catch (e) {
        // like Go's keeper sync: drop the expired token; a changed snapshot restarts the walk
        if (e.res?.error !== 'snapshot_expired' || ++retries > 3) throw e
        req = e.res.snapshot_changed ? (ids = [], {}) : { ...req, snapshot_token: undefined }
        continue
      }
      ids.push(...page.ids || [])
      if (!page.has_more) return ids
      if (!page.ids?.length) throw Error('history: paging made no progress')
      req = {
        snapshot_token: page.snapshot_token, generation: page.generation,
        after_timestamp_ms: page.next_timestamp_ms, after_author_member_id: page.next_author_member_id, after_message_id: page.next_message_id
      }
    }
  }
  /**
   * Bodies of `ids` in batches of 64, newest batch first: { kept: verified messages of this group for
   * which keep(m) holds (decoded), oldest: the oldest timestamp in the batch }.
   */
  async function * bodies (ids, keep) {
    for (let end = ids.length; end > 0; end -= 64) {
      let want = ids.slice(Math.max(0, end - 64), end)
      const kept = []; let oldest = Infinity
      while (want.length) {
        const b = await rpc(HISTORY, { version: 2, mode: 'bodies', ids: want })
        // only bodies we asked for, of this group; a truncated reply (has_more) is continued
        const done = new Set(b.missing)
        for (const m of b.messages || []) {
          if (!want.includes(m.id) || done.has(m.id)) continue
          done.add(m.id)
          if (m.group_id !== groupId) continue
          oldest = Math.min(oldest, m.timestamp)
          if (keep(m) && await verify(m)) kept.push(decode(m))
        }
        const rest = want.filter((id) => !done.has(id))
        if (!b.has_more || rest.length === want.length) break
        want = rest
      }
      yield { kept, oldest }
    }
  }

  const shutdown = () => {
    closing = true
    for (const stop of [...waits]) stop()
    conn?.close()
    conn = null; out = null
    attemptCtl?.abort(closedError())
    try { channel?.close() } catch {}
    channel = null
  }
  /** another page of this browser connected with this key: it owns the key now; stop for good */
  const replaced = () => {
    if (closing) return
    stopped = Object.assign(Error('this key was opened in another tab of this browser; this one stopped'), { code: 'replaced' })
    shutdown()
    onerror(stopped)
  }

  try { await connect(true, new AbortController()) } catch (e) { shutdown(); throw e }
  joinedAt = Date.now()

  const g = {
    me,
    /** the current connection to the node (null while reconnecting) */
    get conn () { return conn },
    /** false while the connection to the node is down and being made again */
    get connected () { return !!conn },
    /**
     * true while the drops look like another tab or agent using this key (reported once to onerror with
     * code 'contended'); the client keeps reconnecting, every 60 s then every 5 min, until a connection lasts
     */
    get contended () { return contended && !(conn && Date.now() - conn.at >= SHORT_MS) },
    /** set (code 'replaced') once another page of this browser connected with this key; no more reconnecting */
    get stopped () { return stopped },
    topic,
    /** roster checkpoint id cited by new messages */
    get rosterHead () { return r.canonical },
    /** refresh and return the /entmoot/membership/1 answer (all checkpoints and records, canonical) */
    async roster () { return (r = await roster(conn)) },
    /** call fn(msg) for every verified live message whose topics match pattern ("+", "#" wildcards) */
    on (pattern, fn) { subs.push([pattern, fn]); return g },
    /**
     * feed mode: receive the live messages matching these patterns from now on (replaces the earlier
     * ones; [] stops the feed). Kept across reconnects.
     */
    feed (p) {
      if (!feedMode) throw Error('feed() needs join({ feed })')
      if (stopped) throw stopped
      setPatterns(checkPatterns(p))
      if (!patterns.length) { feedNow?.st?.close(); feedNow = null } else if (feedNow?.st) feedNow.st.write(feedLine()); else if (conn) openFeed(conn)
      return g
    },
    /** newest n (at most 256) verified stored messages matching any of the patterns, oldest first */
    recent,
    /** sign and gossip a message; resolves with its id. Rejects with code 'offline' while reconnecting. */
    async publish (t, content) {
      if (!validTopic(t)) throw Error('invalid topic: ' + JSON.stringify(t))
      if (stopped) throw stopped
      if (!out) throw offline() // reconnecting, or reopening our gossip stream on this connection
      const via = out // the connection's gossip stream this message goes out on
      const body = b64(typeof content === 'string' ? enc(content) : content) || undefined // now: the caller may reuse its buffer
      const timestamp = nextDate()
      const early = timestamp - Date.now() - FUTURE_MS
      if (early >= 0) await wait(early + 1, 'future') // until nodes accept that date
      const m = await sign('message/v2', {
        version: 2, group_id: groupId, author: me, timestamp, topics: [t],
        content: body, roster_head: r.canonical
      }, seed)
      const data = enc(JSON.stringify(m))
      const sn = new Uint8Array(8); new DataView(sn.buffer).setBigUint64(0, ++seq)
      const fields = [[1, peerIdBytes(pub)], [2, data], [3, sn], [4, topic]]
      seen.add(hex(await sha256(cat(enc('entmoot/pubsub-envelope/v2\0'), data))))
      const sig = await edSign(seed, cat(PUBSUB_SIG, pb(fields)))
      // the connection may have dropped (or been replaced) while we signed: then nothing would be sent
      if (out !== via || !via) throw offline()
      delivered.add(m.id)
      via.write(lp(pb([[2, pb([...fields, [5, sig]])]])))
      return m.id
    },
    /** newest n verified stored messages of this group matching pattern, oldest first */
    async history (pattern, n = 50) {
      const got = new Map()
      for await (const { kept } of bodies(await listIds(), (m) => m.topics?.some((t) => match(pattern, t)))) {
        for (const m of kept) got.set(m.id, m)
        if (got.size >= n) break
      }
      return [...got.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-n)
    },
    /** close the connection for good: no reconnect, a reconnect in progress is cancelled, no timers left */
    close () { shutdown() }
  }
  return g
}

const decode = (m) => ({ ...m, text: m.content ? dec(unb64(m.content)) : '' })
