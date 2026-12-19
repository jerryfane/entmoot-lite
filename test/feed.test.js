// Feed mode (join({ feed })): the client takes live messages from /entmoot/feed/1 instead of the group's
// gossip, refills gaps from history mode "recent", and keeps both across reconnects.
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from '../src/index.js'
import { clock } from '../src/clock.js'
import { validPattern } from '../src/entmoot.js'
import { unpb } from '../src/pb.js'
import { b64, cat, dec, enc } from '../src/util.js'
import { GROUP, msg, until, member } from './member-node.js'

const FEED = '/entmoot/feed/1'
const tick = () => new Promise((resolve) => setTimeout(resolve, 50))
const { gossipLostMs, pingMs, resubscribeMs } = clock

test('feed: no resubscribe however long the topic stays silent', async () => {
  const { me, node } = feedNode()
  clock.pingMs = 20; clock.resubscribeMs = 50
  node.raw['/ipfs/ping/1.0.0'] = async (s) => s.write((await s.read(32)).slice())
  try {
    const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, feed: true })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(node.subscribed.length, 0)
    g.close()
  } finally { clock.pingMs = pingMs; clock.resubscribeMs = resubscribeMs }
})

test('feed: the node ending its gossip stream does not reconnect (live comes over the feed)', async () => {
  const { me, node } = feedNode()
  clock.gossipLostMs = 100
  const errors = []
  try {
    const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, feed: true, onerror: (e) => errors.push(e) })
    const first = node.pc
    ;(await first.openToClient('/meshsub/1.1.0')).close()
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(node.pc, first)
    assert.equal(g.connected, true)
    assert.deepEqual(errors, [])
    g.close()
  } finally { clock.gossipLostMs = gossipLostMs }
})

test('feed: the node ending our gossip stream: a new one carries publishes, no SUBSCRIBE', async () => {
  const { me, node } = feedNode()
  const errors = []
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, feed: true, onerror: (e) => errors.push(e) })
  await until(() => node.outs.length === 1)
  node.outs[0].close()
  await until(() => errors.length === 1)
  assert.equal(errors[0].code, 'subscription_lost')
  const id = await g.publish('t/a', 'after')
  await until(() => node.published.some((m) => m.id === id))
  assert.equal(node.outs.length, 2)
  assert.equal(node.subscribed.length, 0)
  g.close()
})

/**
 * member() plus a feed: node.feeds (one per stream: its connection, the requests read, send(frame),
 * write(bytes)), node.recents (recent requests, answered with the newest matching node.messages),
 * node.lists (list requests), node.published (messages gossiped by the client) and node.outs (the
 * client's gossip streams).
 */
function feedNode () {
  const { me, node } = member()
  node.feeds = []; node.recents = []; node.lists = 0; node.published = []; node.outs = []
  node.raw[FEED] = async (s) => {
    const f = { pc: node.pc, requests: [], write: (b) => s.write(b), send: (x) => s.write(enc(JSON.stringify(x) + '\n')), closed: false }
    node.feeds.push(f)
    try {
      for (;;) { f.requests.push(JSON.parse(dec(await s.line()))); f.send({ version: 1, ok: true }) }
    } catch { f.closed = true }
  }
  const history = node.handlers['/entmoot/history/2']
  node.handlers['/entmoot/history/2'] = (req) => {
    if (req.mode === 'list') node.lists++
    if (req.mode !== 'recent') return history(req)
    node.recents.push(req)
    const hit = node.messages.filter((m) => m.topics.some((t) => req.topics.some((p) => p === t || p.endsWith('#'))))
    return { version: 2, request_id: req.request_id, messages: hit.slice(-req.limit) }
  }
  node.raw['/meshsub/1.1.0'] = async (s) => {
    const pc = node.pc
    node.outs.push(s)
    for (;;) {
      const r = unpb(await s.lp())
      if (r[1]) node.subscribed.push(pc)
      for (const raw of r[2] || []) node.published.push(JSON.parse(dec(unpb(raw)[2][0])))
    }
  }
  return { me, node }
}

test('feed: live messages come from the feed, not a subscription; publishing still gossips', async () => {
  const { me, node } = feedNode()
  const errors = []
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, feed: ['t/a'], onerror: (e) => errors.push(e) })
  const got = []
  g.on('t/#', (m) => got.push(m))
  await until(() => node.feeds[0]?.requests.length === 1)
  assert.deepEqual(node.feeds[0].requests[0], { version: 1, group_id: GROUP, topics: ['t/a'] })

  const good = await msg('on the feed')
  const forged = { ...(await msg('forged')), content: b64(enc('changed')) }
  const elsewhere = { ...(await msg('other group')), group_id: b64(new Uint8Array(32).fill(99)) }
  for (const m of [forged, elsewhere, good]) node.feeds[0].send({ message: m })
  // a message line that arrives in two pieces is still one message
  const split = enc(JSON.stringify({ message: await msg('in two pieces') }) + '\n')
  node.feeds[0].write(split.subarray(0, 100)); await tick(); node.feeds[0].write(split.subarray(100))
  await until(() => got.length === 2)
  assert.deepEqual(got.map((m) => m.text), ['on the feed 1', 'in two pieces 4'])

  const id = await g.publish('t/a', 'hello')
  await until(() => node.published.length === 1)
  assert.equal(node.published[0].id, id)
  await tick()
  assert.equal(node.subscribed.length, 0, 'no SUBSCRIBE in feed mode')
  assert.deepEqual(errors, [])
  g.close()
})

test('feed: g.feed() replaces the patterns on the open stream; [] stops it; feed: true waits for patterns', async () => {
  const { me, node } = feedNode()
  const errors = []
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, feed: true, onerror: (e) => errors.push(e) })
  await tick()
  assert.equal(node.feeds.length, 0, 'no patterns, no feed')

  g.feed(['t/a', 'world/+/chat'])
  await until(() => node.feeds[0]?.requests.length === 1)
  g.feed(['t/#'])
  await until(() => node.feeds[0].requests.length === 2)
  assert.equal(node.feeds.length, 1, 'same stream')
  assert.deepEqual(node.feeds[0].requests.map((r) => r.topics), [['t/a', 'world/+/chat'], ['t/#']])

  g.feed([])
  await until(() => node.feeds[0].closed)
  g.feed(['t/b'])
  await until(() => node.feeds[1]?.requests.length === 1)
  assert.deepEqual(node.feeds[1].requests[0].topics, ['t/b'])
  assert.deepEqual(errors, [], 'stopping the feed is not an error')

  assert.throws(() => g.feed(['t/#/x']), /patterns/)
  assert.throws(() => g.feed(Array(65).fill('t')), /patterns/)
  g.close()
  await assert.rejects(join({ addr: node.addr, groupId: GROUP, key: me.seed, feed: 't/a' }), /patterns/, 'a lone string is refused')
  const plain = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  assert.throws(() => plain.feed(['t/a']), /needs join/)
  plain.close()
})

test('feed: a drop notice is reported and refilled from recent, without repeating delivered messages', async () => {
  const { me, node } = feedNode()
  const drops = []
  node.messages.push(await msg('stored before the join')) // history, not a missed live message
  await tick()
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, feed: ['t/a'], ondropped: (n) => drops.push(n) })
  const got = []
  g.on('t/a', (m) => got.push(m))
  await until(() => node.feeds[0]?.requests.length === 1)
  const seen = await msg('seen live'); const lost = await msg('lost in the queue')
  node.messages.push(seen, lost)
  node.feeds[0].send({ message: seen })
  await until(() => got.length === 1)
  node.feeds[0].send({ dropped: 3 })
  await until(() => got.length === 2)
  assert.deepEqual(drops, [3])
  assert.deepEqual(node.recents.map((r) => [r.topics, r.limit]), [[['t/a'], 256]])
  assert.deepEqual(got.map((m) => [m.text.replace(/ \d+$/, ''), !!m.late]), [['seen live', false], ['lost in the queue', true]])
  g.close()
})

test('feed: a burst of drop notices makes one refill and at most one more', async () => {
  const { me, node } = feedNode()
  const drops = []
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, feed: ['t/a'], ondropped: (n) => drops.push(n) })
  await until(() => node.feeds[0]?.requests.length === 1)
  node.feeds[0].write(enc('{"dropped":1}\n{"dropped":2}\n{"dropped":3}\n{"dropped":4}\n'))
  await until(() => drops.length === 4)
  await until(() => node.recents.length === 2)
  await tick(); await tick()
  assert.equal(node.recents.length, 2)
  g.close()
})

test('feed: a refill cut off by a dropped connection does not stop later refills', async () => {
  const { me, node } = feedNode()
  const history = node.handlers['/entmoot/history/2']
  let hang = true
  node.handlers['/entmoot/history/2'] = (req) => req.mode === 'recent' && hang ? (hang = false, node.recents.push(req), new Promise(() => {})) : history(req)
  let reconnects = 0
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, feed: ['t/a'], onreconnect: () => reconnects++, onerror: () => {} })
  await until(() => node.feeds[0]?.requests.length === 1)
  node.feeds[0].send({ dropped: 1 })
  await until(() => node.recents.length === 1)
  node.drop()
  await until(() => reconnects === 1, 5000)
  await until(() => node.feeds[1]?.requests.length === 1)
  const before = node.recents.length // the first refill and the catch-up
  node.feeds[1].send({ dropped: 1 })
  await until(() => node.recents.length === before + 1)
  g.close()
})

test('feed: a malformed line is reported and skipped; messages outside the patterns are dropped', async () => {
  const { me, node } = feedNode()
  const errors = []
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, feed: ['t/b'], onerror: (e) => errors.push(e) })
  const got = []
  g.on('t/#', (m) => got.push(m))
  await until(() => node.feeds[0]?.requests.length === 1)
  node.feeds[0].send({ message: await msg('for t/a, not asked for') })
  node.feeds[0].write(enc('null\nnot json\n'))
  await until(() => errors.length === 1)
  assert.deepEqual(got, [])
  g.feed(['t/a'])
  await until(() => node.feeds[0].requests.length === 2)
  node.feeds[0].send({ message: await msg('after the bad line') })
  await until(() => got.length === 1)
  assert.equal(node.feeds.length, 1, 'the same feed went on')
  g.close()
})

test('feed: an error frame is reported and ends the feed', async () => {
  const { me, node } = feedNode()
  const after = enc(JSON.stringify({ message: await msg('after the error') }) + '\n')
  node.raw[FEED] = async (s) => { await s.line(); s.write(cat(enc('{"version":1,"error":"too_many_feeds"}\n'), after)) }
  const errors = []
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, feed: ['t/a'], onerror: (e) => errors.push(e) })
  const got = []
  g.on('t/#', (m) => got.push(m))
  await until(() => errors.length === 1)
  assert.match(errors[0].message, /too_many_feeds/)
  await tick()
  assert.deepEqual(got, [], 'nothing read after the error')
  g.close()
})

test('a request waiting on a connection that drops fails instead of waiting forever', async () => {
  const { me, node } = feedNode()
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: () => {} })
  node.handlers['/entmoot/history/2'] = () => new Promise(() => {})
  const pending = g.recent(['t/a'])
  await tick()
  node.drop()
  await assert.rejects(pending, /connection closed/)
  g.close()
})

test('a stream still opening when its connection drops fails too', async () => {
  const { me, node } = feedNode()
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: () => {} })
  // a channel that never opens: a closed RTCPeerConnection gives it no close event either
  node.pc.createDataChannel = () => ({ readyState: 'connecting', send () {}, close () { this.readyState = 'closed' } })
  const pending = g.recent(['t/a'])
  await tick()
  node.drop()
  await assert.rejects(pending, /connection closed/)
  g.close()
})

test('feed: a pattern added while offline gets no catch-up from before it was asked for', async () => {
  const { me, node } = feedNode()
  let reconnects = 0
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, feed: ['t/x'], onreconnect: () => reconnects++, onerror: () => {} })
  const got = []
  g.on('t/#', (m) => got.push(m))
  await until(() => node.feeds[0]?.requests.length === 1)
  node.drop()
  node.messages.push(await msg('before t/a was asked for'))
  await tick()
  g.feed(['t/x', 't/a'])
  await until(() => reconnects === 1, 5000)
  await until(() => node.recents.length === 1)
  await tick()
  assert.deepEqual(got, [])
  g.close()
})

test('feed: after a reconnect the feed reopens with the current patterns and the gap comes from recent', async () => {
  const { me, node } = feedNode()
  let reconnects = 0
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, feed: ['t/x'], onreconnect: () => reconnects++ })
  const got = []
  g.on('t/#', (m) => got.push(m))
  g.feed(['t/a'])
  await until(() => node.feeds[0]?.requests.length === 2)
  const firstPc = node.pc
  node.drop()
  node.messages.push(await msg('stored while we were away'))
  await tick()
  g.feed(['t/a']) // the same patterns again, while offline: the catch-up keeps its own floor
  await until(() => reconnects === 1, 5000) // the first attempt waits 1 s
  assert.notEqual(node.pc, firstPc)
  await until(() => node.feeds[1]?.requests.length === 1)
  assert.equal(node.feeds[1].pc, node.pc)
  assert.deepEqual(node.feeds[1].requests[0].topics, ['t/a'])
  assert.equal(node.lists, 0, 'no full id list in feed mode')
  assert.deepEqual(node.recents.at(-1).topics, ['t/a'])
  assert.deepEqual(got.map((m) => [m.text.replace(/ \d+$/, ''), m.late]), [['stored while we were away', true]])
  assert.equal(node.subscribed.length, 0)
  g.close()
})

test('recent: verified messages of this group that match, oldest first', async () => {
  const { me, node } = feedNode()
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  const a = await msg('a'); await tick(); const b = await msg('b') // distinct timestamps: the order is by time
  const forged = { ...(await msg('forged')), content: b64(enc('changed')) }
  node.messages.push(a, forged, b)
  node.handlers['/entmoot/history/2'] = (req) => ({ version: 2, request_id: req.request_id, messages: [b, forged, a, { ...a, id: 'x', group_id: 'other' }] })
  const got = await g.recent(['t/+'], 1000)
  assert.deepEqual(got.map((m) => m.text.replace(/ \d+$/, '')), ['a', 'b'])
  assert.deepEqual(await g.recent(['t/b'], 5), [], 'messages not matching the patterns are dropped')
  assert.deepEqual(await g.recent([]), [])
  await assert.rejects(g.recent(['t/#x']), /patterns/)
  g.close()
})

test('recent: the request carries the patterns and a limit of 1 to 256; the reply is cut to the newest n', async () => {
  const { me, node } = feedNode()
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  await g.recent(['t/a', 'u/#'], 1000)
  await g.recent(['t/a'])
  await g.recent(['t/a'], 0)
  await g.recent(['t/a'], NaN)
  assert.deepEqual(node.recents.map((r) => [r.version, r.mode, r.group_id, r.topics, r.limit]),
    [[2, 'recent', GROUP, ['t/a', 'u/#'], 256], [2, 'recent', GROUP, ['t/a'], 64], [2, 'recent', GROUP, ['t/a'], 1], [2, 'recent', GROUP, ['t/a'], 1]])
  for (const t of ['one', 'two', 'three']) { node.messages.push(await msg(t)); await tick() }
  node.handlers['/entmoot/history/2'] = (req) => ({ version: 2, request_id: req.request_id, messages: node.messages })
  assert.deepEqual((await g.recent(['t/a'], 2)).map((m) => m.text.replace(/ \d+$/, '')), ['two', 'three'])
  assert.equal((await g.recent(['t/a'], 2)).more, false)
  node.handlers['/entmoot/history/2'] = (req) => ({ version: 2, request_id: req.request_id, messages: node.messages, has_more: true })
  assert.equal((await g.recent(['t/a'], 2)).more, true, 'has_more: the node stopped short, older matches may exist')
  g.close()
})

test('validPattern: wildcards only as whole segments, "#" only last', () => {
  for (const p of ['t', 't/a', '+', '#', 't/+/c', 't/#', '+/+/#']) assert.ok(validPattern(p), p)
  for (const p of ['', 't/', '/t', 't//a', 't/#/a', 't+', 'a#', 't a', '#/#', 'é']) assert.ok(!validPattern(p), p)
})
