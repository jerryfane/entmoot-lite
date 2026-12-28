// join()'s reconnect loop: backoff (fake timers), offline calls, close() at every stage, removal, pings,
// attempt deadlines, publish racing a drop, the whole catch-up backlog, and no timers left after close().
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from '../src/index.js'
import { clock } from '../src/clock.js'
import { GROUP, until, msg, member } from './member-node.js'
import { pubsubTopic } from '../src/entmoot.js'
import { pb, unpb } from '../src/pb.js'
import { dec, enc, lp } from '../src/util.js'

const real = { ...clock }
const { now } = Date
test.afterEach(() => { Object.assign(clock, real); Date.now = now })
/**
 * Date.now stands still, so a slow host cannot let resubscribeMs pass. The returned function moves it on by ms
 * and resolves once the client has checked it: the second ping from then on comes after the check of the first.
 */
const heldClock = (node) => {
  let at = now(); let pings = 0
  Date.now = () => at
  node.raw['/ipfs/ping/1.0.0'] = async (s) => { pings++; s.write((await s.read(32)).slice()) }
  return async (ms) => { at += ms; const n = pings + 2; await until(() => pings >= n) }
}
/** backoff waits end at once (and are logged); other timers (pings, deadlines) are real */
const instantBackoff = () => {
  const log = []
  clock.timer = (ms, fn, kind) => {
    if (kind !== 'backoff') return real.timer(ms, fn, kind)
    log.push(ms)
    queueMicrotask(fn)
    return () => {}
  }
  return log
}
const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))
/**
 * Another session taking the key: drop each connection as soon as it is set up (the client subscribed on it),
 * while active() holds. Waiting for that, not a fixed delay, keeps slow hosts from dropping mid-attempt.
 */
const dropOnceUp = (node, active = () => true) => {
  node.onsubscribe = (pc) => setTimeout(() => active() && node.pc === pc && node.drop())
}

// go-libp2p-pubsub drops a peer for good, connection still up, when reopening its gossip stream to it fails:
// pings still pass, so only the missing gossip stream shows it.
test('gossip lost: the node ends its gossip stream and opens none again: reported and reconnected', async () => {
  const { me, node } = member()
  instantBackoff()
  clock.gossipLostMs = 200
  const errors = []
  let reconnects = 0
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e), onreconnect: () => reconnects++ })
  const got = []
  g.on('t/#', (m) => got.push(m))
  const first = node.pc
  const gossip = await first.openToClient('/meshsub/1.1.0')
  await tick()
  gossip.close() // the node's writer to us died ...
  await tick(100)
  assert.equal(node.pc, first, 'not before gossipLostMs')
  await until(() => reconnects === 1, 3000) // ... and never came back
  assert.deepEqual(errors.map((e) => e.code), ['gossip_lost'])
  assert.notEqual(node.pc, first)
  await node.live(await msg('live on the new connection'))
  await until(() => got.length === 1)
  g.close()
})

test('gossip lost: a gossip stream that comes back in time keeps the connection; one never opened is not watched', async () => {
  const { me, node } = member()
  clock.gossipLostMs = 200
  const errors = []
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e) })
  const got = []
  g.on('t/#', (m) => got.push(m))
  await tick(400)
  assert.equal(g.connected, true, 'a node that has not opened its gossip stream yet is not a lost one')
  const first = node.pc
  ;(await first.openToClient('/meshsub/1.1.0')).close()
  await tick(50)
  await node.live(await msg('on the new gossip stream')) // a new stream, within gossipLostMs
  await until(() => got.length === 1)
  await tick(400)
  assert.equal(node.pc, first)
  assert.equal(g.connected, true)
  assert.deepEqual(errors, [])
  g.close()
})

test('gossip lost: a gossip stream that came and went while connecting is watched once connected', async () => {
  const { me, node } = member()
  instantBackoff()
  clock.gossipLostMs = 200
  const membership = node.handlers['/entmoot/membership/1']
  let first
  node.handlers['/entmoot/membership/1'] = async (req) => {
    if (!first) { first = node.pc; (await first.openToClient('/meshsub/1.1.0')).close(); await tick() }
    return membership(req)
  }
  const errors = []
  let reconnects = 0
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e), onreconnect: () => reconnects++ })
  await until(() => reconnects === 1, 3000)
  assert.deepEqual(errors.map((e) => e.code), ['gossip_lost'])
  assert.notEqual(node.pc, first)
  g.close()
})

test('gossip lost: the wait counts from the last gossip stream ending, not from an earlier one', async () => {
  const { me, node } = member()
  instantBackoff()
  clock.gossipLostMs = 400
  const errors = []
  let reconnects = 0
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e), onreconnect: () => reconnects++ })
  const first = node.pc
  const a = await first.openToClient('/meshsub/1.1.0')
  const b = await first.openToClient('/meshsub/1.1.0')
  a.close() // b still carries gossip: nothing to wait for
  await tick(300)
  b.close() // the last one: the wait starts now ...
  await tick(100)
  const c = await first.openToClient('/meshsub/1.1.0') // ... and ends, a new one came
  await tick(100)
  c.close() // starts again
  await tick(300) // 800 ms after a, 500 after b, 300 after c
  assert.equal(node.pc, first, 'dropped before gossipLostMs had passed since the last stream ended')
  await until(() => reconnects === 1, 3000)
  assert.deepEqual(errors.map((e) => e.code), ['gossip_lost'])
  g.close()
})

test('resubscribe: nothing on our topic for resubscribeMs sends SUBSCRIBE again on the same connection', async () => {
  const { me, node } = member()
  clock.pingMs = 20; clock.resubscribeMs = 100
  const pass = heldClock(node)
  const grafts = []
  node.raw['/meshsub/1.1.0'] = async (s) => { const pc = node.pc; for (;;) { const r = unpb(await s.lp()); if (r[1]) { node.subscribed.push(pc); grafts.push(!!r[3]) } } }
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  const pc = node.pc
  await until(() => node.subscribed.length === 1)
  for (const [ms, want] of [[99, 1], [1, 2], [0, 2], [99, 2], [1, 3]]) {
    await pass(ms)
    assert.equal(node.subscribed.length, want, 'once per resubscribeMs, not at every ping')
  }
  assert.ok(node.subscribed.every((x) => x === pc), 'no reconnect, the same connection')
  assert.deepEqual(grafts, [true, false, false], 'GRAFT only with the first SUBSCRIBE: a repeat inside a PRUNE backoff would renew it')
  g.close()
})

test('resubscribe: IHAVEs on our topic keep it from repeating', async () => {
  const { me, node } = member()
  clock.pingMs = 20; clock.resubscribeMs = 150
  const pass = heldClock(node)
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  await until(() => node.subscribed.length === 1)
  const st = await node.pc.openToClient('/meshsub/1.1.0')
  const topic = await pubsubTopic(GROUP)
  for (let i = 0; i < 4; i++) { await pass(100); st.write(lp(pb([[3, pb([[1, pb([[1, topic], [2, [new Uint8Array(32).fill(i)]]])]])]]))); await pass(0) }
  assert.equal(node.subscribed.length, 1)
  g.close()
})

test('resubscribe: IHAVEs on another topic do not count as ours', async () => {
  const { me, node } = member()
  clock.pingMs = 20; clock.resubscribeMs = 150
  node.raw['/ipfs/ping/1.0.0'] = async (s) => s.write((await s.read(32)).slice())
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  await until(() => node.subscribed.length === 1)
  const st = await node.pc.openToClient('/meshsub/1.1.0')
  for (let i = 0; i < 12 && node.subscribed.length === 1; i++) { st.write(lp(pb([[3, pb([[1, pb([[1, 'another-group'], [2, [new Uint8Array(32).fill(i)]]])]])]]))); await tick(40) }
  assert.ok(node.subscribed.length > 1)
  g.close()
})

test('resubscribe: messages on our topic keep it from repeating', async () => {
  const { me, node } = member()
  clock.pingMs = 20; clock.resubscribeMs = 150
  const pass = heldClock(node)
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  await until(() => node.subscribed.length === 1)
  const got = []
  g.on('#', (m) => got.push(m))
  for (let i = 0; i < 4; i++) { await pass(100); await node.live(await msg('m' + i)); await until(() => got.length > i) }
  assert.equal(node.subscribed.length, 1)
  g.close()
})

test('resubscribe: messages on another topic do not count as ours', async () => {
  const { me, node } = member()
  clock.pingMs = 20; clock.resubscribeMs = 150
  node.raw['/ipfs/ping/1.0.0'] = async (s) => s.write((await s.read(32)).slice())
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  await until(() => node.subscribed.length === 1)
  const st = await node.pc.openToClient('/meshsub/1.1.0')
  const data = enc(JSON.stringify(await msg('elsewhere')))
  for (let i = 0; i < 12 && node.subscribed.length === 1; i++) { st.write(lp(pb([[2, pb([[2, data], [4, 'another-group']])]]))); await tick(40) }
  assert.ok(node.subscribed.length > 1)
  g.close()
})

/**
 * The node's side of our gossip streams: node.outs holds each one we opened with the connection it came on;
 * each RPC we send on one is recorded in node.rpcs as [stream index, rpc].
 */
const recordOuts = (node) => {
  node.outs = []; node.rpcs = []
  node.raw['/meshsub/1.1.0'] = async (s) => {
    const i = node.outs.push({ s, pc: node.pc }) - 1
    for (;;) { const r = unpb(await s.lp()); node.rpcs.push([i, r]); if (r[1]) node.subscribed.push(node.pc) }
  }
}

// go-libp2p-pubsub drops a peer's subscriptions when the stream it reads from that peer ends, connection still up
test('out stream lost: the node ends our gossip stream: a new one carries SUBSCRIBE and publishes, same connection', async () => {
  const { me, node } = member()
  recordOuts(node)
  const errors = []
  let reconnects = 0
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e), onreconnect: () => reconnects++ })
  await until(() => node.subscribed.length === 1)
  const pc = node.pc
  node.outs[0].s.close()
  await until(() => node.subscribed.length === 2)
  assert.equal(node.outs.length, 2)
  assert.equal(node.outs[1].pc, pc, 'the same connection')
  assert.equal(reconnects, 0)
  assert.deepEqual(errors.map((e) => e.code), ['subscription_lost'])
  assert.equal(errors[0].cause.message, 'channel closed', 'how the stream ended, to tell a reset from a closed channel')
  const id = await g.publish('t/a', 'after')
  await until(() => node.rpcs.some(([i, r]) => i === 1 && r[2]))
  const sent = unpb(node.rpcs.find(([i, r]) => i === 1 && r[2])[1][2][0])
  assert.equal(JSON.parse(dec(sent[2][0])).id, id)
  g.close()
})

test('out stream lost: a new gossip stream that ends again soon makes the client connect again', async () => {
  const { me, node } = member()
  recordOuts(node)
  instantBackoff()
  let reconnects = 0
  const errors = []
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e), onreconnect: () => reconnects++ })
  await until(() => node.subscribed.length === 1)
  const first = node.pc
  node.outs[0].s.frame([[1, 2]]) // RESET, then the channel closes, as go-libp2p's Stream.Reset does
  node.outs[0].s.close()
  await until(() => node.outs.length === 2)
  assert.equal(errors[0].cause.message, 'stream reset')
  node.outs[1].s.close()
  await until(() => reconnects === 1)
  assert.notEqual(node.pc, first)
  g.close()
})

test('out stream lost: a replacement that lived past outLostMs is replaced again, no reconnect', async () => {
  const { me, node } = member()
  recordOuts(node)
  clock.outLostMs = 100
  let reconnects = 0
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onreconnect: () => reconnects++ })
  await until(() => node.subscribed.length === 1)
  node.outs[0].s.close()
  await until(() => node.subscribed.length === 2)
  await tick(200)
  node.outs[1].s.close()
  await until(() => node.subscribed.length === 3)
  assert.equal(reconnects, 0)
  assert.ok(node.outs.every((o) => o.pc === node.pc))
  g.close()
})

test('out stream lost: a replacement the node refuses to open makes the client connect again', async () => {
  const { me, node } = member()
  recordOuts(node)
  instantBackoff()
  const serveOut = node.raw['/meshsub/1.1.0']
  let first
  // the first connection answers 'na' to /meshsub once its first stream is up
  Object.defineProperty(node.raw, '/meshsub/1.1.0', { configurable: true, get: () => node.pc === first ? undefined : serveOut })
  let reconnects = 0
  const errors = []
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e), onreconnect: () => reconnects++ })
  await until(() => node.subscribed.length === 1)
  first = node.pc
  node.outs[0].s.close()
  await until(() => reconnects === 1)
  assert.notEqual(node.pc, first)
  await until(() => node.subscribed.length === 2)
  assert.deepEqual(errors.map((e) => e.code), [])
  g.close()
})

test('out stream lost: publish rejects offline while the replacement opens, then goes out on it', async () => {
  const { me, node } = member()
  recordOuts(node)
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: () => {} })
  await until(() => node.subscribed.length === 1)
  const held = node.holdNext() // the replacement's channel stays unopened until the publish is done
  node.outs[0].s.close()
  const open = await held
  assert.equal(g.connected, true)
  await assert.rejects(g.publish('t/a', 'too soon'), (e) => e.code === 'offline')
  open()
  await until(() => node.subscribed.length === 2)
  await g.publish('t/a', 'now')
  await until(() => node.rpcs.some(([i, r]) => i === 1 && r[2]))
  g.close()
})

test('out stream lost: close() from the subscription_lost callback leaves nothing running or sendable', async () => {
  const { me, node } = member()
  recordOuts(node)
  let g
  const thrown = []
  const onUnhandled = (e) => thrown.push(e)
  process.on('unhandledRejection', onUnhandled)
  try {
    g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => e.code === 'subscription_lost' && g.close() })
    await until(() => node.subscribed.length === 1)
    node.outs[0].s.close()
    await until(() => node.outs.length === 2)
    await tick()
    await assert.rejects(g.publish('t/a', 'after close'), (e) => e.code === 'offline')
    assert.deepEqual(thrown, [])
  } finally { process.off('unhandledRejection', onUnhandled) }
})

test('out stream lost: streams failing with their connection are a reconnect, not subscription_lost', async () => {
  const { me, node } = member()
  recordOuts(node)
  instantBackoff()
  let reconnects = 0
  const errors = []
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e), onreconnect: () => reconnects++ })
  await until(() => node.subscribed.length === 1)
  node.outs[0].s.close() // the browser saw the channel close first ...
  await tick(0) // (its replacement is opening)
  node.drop() // ... then the connection fail
  await until(() => reconnects === 1)
  await until(() => node.subscribed.length === 2)
  assert.deepEqual(errors.map((e) => e.code), [])
  g.close()
})

test('reconnect: backoff is 1 2 5 10 s then every 30 s', async () => {
  const { me, node } = member()
  const Real = globalThis.RTCPeerConnection
  const log = instantBackoff()
  let reconnects = 0
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onreconnect: () => reconnects++, onerror: () => {} })
  globalThis.RTCPeerConnection = class { constructor () { if (log.length >= 6) return new Real(); throw Error('no route to the node') } }
  try {
    node.drop()
    await until(() => reconnects === 1)
    assert.deepEqual(log, [1000, 2000, 5000, 10000, 30000, 30000])
  } finally { globalThis.RTCPeerConnection = Real; g.close() }
})

test('reconnect: offline publish rejects and close stops reconnecting', async () => {
  const { me, node } = member()
  let wake
  clock.timer = (ms, fn, kind) => { if (kind === 'backoff') { wake = fn; return () => {} } return real.timer(ms, fn, kind) }
  let reconnects = 0
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onreconnect: () => reconnects++ })
  const pc = node.pc
  node.drop()
  await until(() => wake)
  assert.equal(g.connected, false)
  await assert.rejects(g.publish('t/a', 'hi'), (e) => e.code === 'offline')
  await assert.rejects(g.history('t/#'), (e) => e.code === 'offline')
  g.close()
  wake()
  await tick()
  assert.equal(node.pc, pc, 'no new dial')
  assert.equal(reconnects, 0)
})

test('reconnect: a removed member stops trying and reports it', async () => {
  const { me, node } = member()
  const log = instantBackoff()
  const errors = []
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e) })
  node.members.clear()
  node.refusal = 'not_member'
  node.drop()
  await until(() => errors.length)
  assert.match(errors[0].message, /no longer a member/)
  await tick()
  assert.deepEqual(log, [1000])
  g.close()
})

test('reconnect: a member refused by a node that is still starting tries again', async () => {
  const { me, node } = member()
  instantBackoff()
  const errors = []
  let reconnects = 0
  const members = [...node.members]
  const g = await join({
    addr: node.addr,
    groupId: GROUP,
    key: me.seed,
    onreconnect: () => reconnects++,
    onerror: (e) => { errors.push(e.message); if (errors.length === 2) for (const id of members) node.members.add(id) }
  })
  try {
    node.members.clear()
    node.drop()
    await until(() => reconnects === 1)
    assert.equal(errors.length, 2)
    assert.match(errors[0], /attempt 1 failed: the node does not count this key as a member/)
  } finally { g.close() }
})

test('reconnect: a node that stops answering pings is dialed again', async () => {
  const { me, node } = member()
  instantBackoff()
  clock.pingMs = 20; clock.pingWaitMs = 50
  const pings = []
  // a live node echoes; a restarted one (same port, session gone) never answers on the old connection
  let silent = false
  node.raw['/ipfs/ping/1.0.0'] = async (s) => { const b = await s.read(32); pings.push(node.pc); if (!silent) s.write(b.slice()) }
  let reconnects = 0
  const errors = []
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onreconnect: () => reconnects++, onerror: (e) => errors.push(e.message) })
  try {
    await until(() => pings.length >= 3)
    assert.equal(reconnects, 0, 'answered pings keep the connection')
    const first = node.pc
    silent = true
    await until(() => reconnects === 1)
    assert.notEqual(node.pc, first)
    assert.ok(errors.includes('the node stopped answering; reconnecting'))
  } finally { g.close() }
})

test('review P1: close during a reconnect attempt cancels it and the connection never comes back', async () => {
  const { me, node } = member()
  instantBackoff()
  let reconnects = 0
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: () => {}, onreconnect: () => reconnects++ })
  // the rejoin's membership request hangs until we let it through
  const answer = node.handlers['/entmoot/membership/1']
  let release; const gate = new Promise((resolve) => { release = resolve })
  let asked = 0
  node.handlers['/entmoot/membership/1'] = async (req) => { asked++; await gate; return answer(req) }
  const first = node.pc
  node.drop()
  await until(() => asked === 1, 5000)
  const candidate = node.pc
  assert.notEqual(candidate, first)
  g.close()
  release()
  await tick(100)
  assert.equal(g.connected, false, 'close() is final')
  assert.equal(candidate.connectionState, 'closed', 'the candidate connection was closed')
  assert.equal(reconnects, 0)
})

test('review P1: a reconnect attempt whose membership request never answers is abandoned and retried', async () => {
  const { me, node } = member()
  instantBackoff()
  clock.attemptMs = 300
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: () => {} })
  const answer = node.handlers['/entmoot/membership/1']
  let asked = 0
  node.handlers['/entmoot/membership/1'] = (req) => ++asked === 1 ? new Promise(() => {}) : answer(req) // first rejoin: silence
  const attempts = []
  const Real = globalThis.RTCPeerConnection
  globalThis.RTCPeerConnection = class extends Real { constructor (...a) { super(...a); attempts.push(this) } }
  try {
    node.drop()
    await until(() => g.connected && attempts.length >= 2, 10000).catch(() => {})
    assert.ok(attempts.length >= 2, 'another attempt after the first one timed out')
    assert.equal(attempts[0].connectionState, 'closed', 'the abandoned attempt was closed')
    assert.equal(g.connected, true)
  } finally { globalThis.RTCPeerConnection = Real; g.close() }
})

test('review P2: publish racing a drop during its last signature rejects instead of resolving unsent', async () => {
  const { me, node } = member()
  clock.timer = (ms, fn, kind) => kind === 'backoff' ? () => {} : real.timer(ms, fn, kind) // stay offline after the drop
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: () => {} })
  const subtle = globalThis.crypto.subtle
  const sign = subtle.sign
  let ed = 0
  subtle.sign = function (alg, ...a) {
    // publish signs twice with Ed25519: the message, then the gossipsub envelope; drop during the second
    if ((alg?.name || alg) === 'Ed25519' && ++ed === 2) node.drop()
    return sign.call(this, alg, ...a)
  }
  try {
    await assert.rejects(g.publish('t/a', 'hi'), (e) => e.code === 'offline')
  } finally { subtle.sign = sign; g.close() }
})

test('review P2: catch-up delivers the whole missed backlog, not just 512', { timeout: 120000 }, async () => {
  const { me, node } = member()
  instantBackoff()
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: () => {} })
  const got = []
  g.on('t/#', (m) => got.push(m))
  const missed = []
  for (let i = 0; i < 520; i++) missed.push(await msg('missed'))
  // stored while the client is away (pushed before the reconnect can list history)
  node.drop()
  node.messages.push(...missed)
  await until(() => got.length >= 520, 100000).catch(() => {})
  assert.equal(got.length, 520)
  assert.ok(got.every((m) => m.late))
  g.close()
})

test('review P3: close leaves no pending timers for backoff or ping', async () => {
  const { me, node } = member()
  const Real = globalThis.RTCPeerConnection
  const realSet = globalThis.setTimeout; const realClear = globalThis.clearTimeout
  const live = new Map() // long timers (≥ 1 s) not yet fired or cleared
  globalThis.setTimeout = (fn, ms, ...a) => {
    const t = realSet(() => { live.delete(t); fn(...a) }, ms)
    if (ms >= 1000) live.set(t, ms)
    return t
  }
  globalThis.clearTimeout = (t) => { live.delete(t); realClear(t) }
  try {
    // connected: the keepalive is waiting for its next ping
    const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: () => {} })
    await tick()
    g.close()
    await tick()
    assert.deepEqual([...live.values()], [], 'no timers after close() while connected')
    // reconnecting: the backoff is waiting
    const h = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: () => {} })
    globalThis.RTCPeerConnection = class { constructor () { throw Error('no route') } }
    node.drop()
    await tick()
    h.close()
    await tick()
    assert.deepEqual([...live.values()], [], 'no timers after close() while reconnecting')
  } finally {
    globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear
    globalThis.RTCPeerConnection = Real
  }
})

test('review-2 P2: the fighting pattern backs off long and keeps retrying (contended, never stopped for good)', async () => {
  const { me, node } = member()
  const waits = []
  clock.timer = (ms, fn, kind) => {
    if (kind !== 'backoff') return real.timer(ms, fn, kind)
    waits.push(ms)
    queueMicrotask(fn)
    return () => {}
  }
  // every connection of this key is closed right after it is set up (another tab keeps taking it) ...
  let fight = true
  let dials = 0
  const Real = globalThis.RTCPeerConnection
  globalThis.RTCPeerConnection = class extends Real { constructor (...a) { super(...a); dials++ } }
  dropOnceUp(node, () => fight)
  const errors = []
  let reconnects = 0
  let g
  try {
    g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e), onreconnect: () => reconnects++ })
    await until(() => waits.filter((ms) => ms === 300000).length >= 2, 10000).catch(() => {})
    assert.equal(errors.filter((e) => e.code === 'contended').length, 1, 'contended reported once')
    assert.equal(g.contended, true)
    assert.deepEqual(waits.slice(0, 5), [1000, 1000, 60000, 300000, 300000], 'long backoff after the fight')
    // ... until the other session goes away: the next attempt sticks
    fight = false
    await until(() => g.connected && reconnects > 0, 5000)
    assert.ok(dials > 3, 'still retrying')
    assert.ok(!errors.some((e) => e.code === 'replaced'), 'no permanent stop')
  } finally { globalThis.RTCPeerConnection = Real; g?.close() }
})

test('review-2 P2: close reaches a dial in progress and closes its RTCPeerConnection', async () => {
  const { me, node } = member()
  instantBackoff()
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: () => {} })
  // from now on dials hang in the handshake (the answer never applies)
  const Real = globalThis.RTCPeerConnection
  const pcs = []
  globalThis.RTCPeerConnection = class extends Real { constructor (...a) { super(...a); pcs.push(this) } setRemoteDescription () { return new Promise(() => {}) } }
  try {
    node.drop()
    await until(() => pcs.length === 1, 5000)
    await tick()
    g.close()
    await tick()
    assert.equal(pcs[0].connectionState, 'closed', 'the dial in progress was closed by close()')
  } finally { globalThis.RTCPeerConnection = Real }
})

test('review-2 P2: an expired attempt closes its dial before the next attempt dials (no overlap)', async () => {
  const { me, node } = member()
  instantBackoff()
  clock.attemptMs = 200
  // the caller's 60 s dial timeout is clamped under the 200 ms attempt deadline
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, timeout: 60000, onerror: () => {} })
  const Real = globalThis.RTCPeerConnection
  const log = []; let made = 0
  globalThis.RTCPeerConnection = class extends Real {
    constructor (...a) { super(...a); this.n = made++; log.push('open ' + this.n) }
    setRemoteDescription () { return new Promise(() => {}) }
    close () { if (this.connectionState !== 'closed') log.push('close ' + this.n); super.close() }
  }
  const t0 = Date.now()
  try {
    node.drop()
    await until(() => log.includes('open 1'), 5000)
    assert.deepEqual(log.slice(0, 3), ['open 0', 'close 0', 'open 1'])
    assert.ok(Date.now() - t0 < 2000, 'the dial was cut at the attempt deadline, not the 60 s dial timeout')
  } finally { globalThis.RTCPeerConnection = Real; g.close() }
})

/** an in-memory BroadcastChannel (same-origin pages of one browser): messages reach other instances by name */
function fakeBroadcast () {
  const all = new Set()
  return class {
    constructor (name) { this.name = name; all.add(this) }
    postMessage (data) { for (const c of all) if (c !== this && c.name === this.name) queueMicrotask(() => c.onmessage?.({ data: structuredClone(data) })) }
    close () { all.delete(this) }
  }
}

test('replaced: another page of this browser connecting with the same key stops this one for good', async () => {
  const { me, node } = member()
  instantBackoff()
  const BC = globalThis.BroadcastChannel
  globalThis.BroadcastChannel = fakeBroadcast()
  const names = []
  const Spy = globalThis.BroadcastChannel
  globalThis.BroadcastChannel = class extends Spy { constructor (n) { super(n); names.push(n) } }
  const errors = []
  try {
    const a = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e) })
    const firstPc = node.pc
    // the second tab: same key, same browser
    const b = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: () => {} })
    await until(() => errors.some((e) => e.code === 'replaced'))
    assert.equal(a.stopped?.code, 'replaced')
    assert.equal(a.connected, false)
    assert.equal(firstPc.connectionState, 'closed')
    await assert.rejects(a.publish('t/a', 'hi'), (e) => e.code === 'replaced')
    await tick(100)
    assert.equal(b.connected, true, 'the new tab keeps the key')
    assert.equal(b.stopped, null)
    // named from the public key, never the seed
    assert.equal(names[0], names[1])
    assert.ok(!names[0].includes(Buffer.from(me.seed).toString('hex').slice(0, 16)))
    b.close()
  } finally { globalThis.BroadcastChannel = BC }
})

test('replaced: without BroadcastChannel (opaque sandbox) the client just keeps reconnecting', async () => {
  const { me, node } = member()
  instantBackoff()
  const BC = globalThis.BroadcastChannel
  globalThis.BroadcastChannel = class { constructor () { throw Error('SecurityError') } }
  try {
    const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: () => {} })
    node.drop()
    await until(() => g.connected, 5000)
    assert.equal(g.stopped, null)
    g.close()
  } finally { globalThis.BroadcastChannel = BC }
})

test('review-3 P2: a newer tab taking over while the old one is in backoff stops the old one', async () => {
  const { me, node } = member()
  // backoff never ends on its own: the old tab stays between attempts
  clock.timer = (ms, fn, kind) => kind === 'backoff' ? () => {} : real.timer(ms, fn, kind)
  const BC = globalThis.BroadcastChannel
  globalThis.BroadcastChannel = fakeBroadcast()
  const errors = []
  try {
    const a = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e) })
    node.drop() // the old transport closed before the new tab connected
    await until(() => !a.connected)
    await tick(5)
    const b = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: () => {} })
    await until(() => errors.some((e) => e.code === 'replaced'), 2000).catch(() => {})
    assert.equal(a.stopped?.code, 'replaced', 'the old tab, in backoff, honoured the takeover')
    assert.equal(b.stopped, null)
    b.close()
  } finally { globalThis.BroadcastChannel = BC }
})

test('review-3 P2: an announcement from an older session never stops the newer tab', async () => {
  const { me, node } = member()
  instantBackoff()
  const BC = globalThis.BroadcastChannel
  const Fake = fakeBroadcast()
  const names = []
  globalThis.BroadcastChannel = class extends Fake { constructor (n) { super(n); names.push(n) } }
  try {
    const b = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: () => {} })
    // an older tab of the same key comes back from its backoff and announces its (re)connection
    const older = new Fake(names[0])
    older.postMessage({ session: 'f'.repeat(32), started: Date.now() - 60000, at: Date.now() })
    await tick(50)
    assert.equal(b.stopped, null, 'the newer tab keeps the key')
    older.close()
    b.close()
  } finally { globalThis.BroadcastChannel = BC }
})

test('review-3 P3: close from the onerror handler on contended creates no new backoff', async () => {
  const { me, node } = member()
  const backoffs = []
  clock.timer = (ms, fn, kind) => {
    if (kind !== 'backoff') return real.timer(ms, fn, kind)
    backoffs.push(ms)
    queueMicrotask(fn)
    return () => {}
  }
  dropOnceUp(node)
  let g
  try {
    g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => { if (e.code === 'contended') g.close() } })
    await until(() => backoffs.length >= 2, 5000)
    await tick(300)
    assert.deepEqual(backoffs, [1000, 1000], 'no 60 s backoff after close() in the callback')
  } finally { g?.close() }
})
