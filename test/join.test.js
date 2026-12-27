// join()/dial() against the fake entmootd in fake-node.js: membership paging, join timestamps,
// cleanup on failure, history paging and binding, publish validation, stream negotiation.
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from '../src/index.js'
import { clock } from '../src/clock.js'
import { dial } from '../src/webrtc.js'
import { sign } from '../src/entmoot.js'
import { b64, dec, enc, lp, unb64 } from '../src/util.js'
import { pb, unpb } from '../src/pb.js'
import { pubsubTopic } from '../src/entmoot.js'
import { fakeNode, edKey, memberOf, tick } from './fake-node.js'

const GROUP = b64(new Uint8Array(32).fill(5))
const CP = b64(new Uint8Array(32).fill(6))
const author = edKey()
const authorInfo = { entmoot_pubkey: b64(author.pub), member_id: memberOf(author.pub), peer_id: 'x' }
const msg = (i, group = GROUP) => sign('message/v2', { version: 2, group_id: group, author: authorInfo, timestamp: 1000 + i, topics: ['t/a'], content: b64(Buffer.from('m' + i)), roster_head: CP }, author.seed)
const after = (r, ts, id) => !ts || r.timestamp > ts || (r.timestamp === ts && r.id > id)

/** A fake node with a one-checkpoint roster and Entmoot sync handlers mirroring Go's. */
function setup ({ members = [], cpMembers = members, records = [], perPage = 512, cpTimestamp = 1000, messages = [] } = {}) {
  const node = fakeNode()
  const st = { members: new Set(members), records, messages, pushed: [] }
  node.state = st
  const isMember = () => st.members.has(memberOf(node.clientPub))
  const authorized = (req) => isMember() || req.capability
  node.handlers['/entmoot/membership/1'] = (req) => {
    if (!authorized(req)) return { version: 1, request_id: req.request_id, error: 'unauthorized' }
    const pending = st.records.filter((r) => after(r, req.after_timestamp, req.after_id))
    const page = pending.slice(0, Math.min(perPage, req.limit || 512))
    return {
      version: 1,
      request_id: req.request_id,
      group_id: GROUP,
      // Go's CheckpointsSince(have_sequence): our one checkpoint has sequence 0. Records: Go sends those after the
      // caller's checkpoint, or its whole retained window when it names one it does not hold at or past its sequence;
      // this fake holds only records after its checkpoint, so both are all of them, cut by the cursor.
      checkpoints: req.have_checkpoint === CP || req.have_sequence > 0 ? undefined : [{ id: CP, sequence: 0, timestamp: cpTimestamp, members: cpMembers.map((member_id) => ({ member_id })) }],
      records: page,
      canonical: CP,
      canonical_sequence: 0,
      next_timestamp: page.at(-1)?.timestamp,
      next_id: page.at(-1)?.id,
      complete: page.length === pending.length
    }
  }
  node.handlers['/entmoot/membership-push/1'] = (req) => {
    st.pushed.push(req.record)
    // Go refuses only a record the canonical checkpoint covers (membership.ErrStale)
    if (req.record.timestamp <= cpTimestamp) return { version: 1, request_id: req.request_id, error: 'malformed', reason: 'roster reject: record predates the current checkpoint' }
    st.records.push(req.record)
    st.members.add(req.record.subject.member_id)
    return { version: 1, request_id: req.request_id, applied: true }
  }
  node.handlers['/entmoot/history/2'] = (req) => {
    if (!isMember()) return { version: 2, request_id: req.request_id, error: 'unauthorized' }
    if (req.mode === 'recent') return { version: 2, request_id: req.request_id, messages: st.messages.slice(-req.limit) }
    if (req.mode === 'list') return { version: 2, request_id: req.request_id, ids: st.messages.map((m) => m.id) }
    return node.bodies ? node.bodies(req) : { version: 2, request_id: req.request_id, messages: st.messages.filter((m) => req.ids.includes(m.id)) }
  }
  node.raw['/meshsub/1.1.0'] = async (s) => { for (;;) node.rpc = await s.lp() }
  return node
}
const record = (i, ts) => ({ id: b64(new Uint8Array(32).fill(i)), kind: 'join', timestamp: ts, subject: { member_id: 'someone' + i } })
const invite = { group_id: GROUP }

test('membership: decided by the node, roster paged to completion', async () => {
  const me = edKey()
  // our join is on the third page of records; the first page alone does not show it
  const node = setup({ members: [memberOf(me.pub)], cpMembers: [], records: [record(1, 1001), record(2, 1002), { ...record(3, 1003), subject: { member_id: memberOf(me.pub) } }], perPage: 1 })
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  assert.equal((await g.roster()).records.length, 3)
  assert.equal(node.state.pushed.length, 0, 'an existing member pushes no join record')
  g.close()
})

test('membership: a rekeyed-in member does not push a needless join', async () => {
  const me = edKey()
  // our key entered by a rekey record (subject = us), which the node's roster honours
  const node = setup({ members: [memberOf(me.pub)], cpMembers: [], records: [{ ...record(1, 1001), kind: 'rekey', subject: { member_id: memberOf(me.pub) } }] })
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, invite })
  assert.equal(node.state.pushed.length, 0)
  g.close()
})

test('join: lands after records dated ahead of our clock, without reading the roster', async () => {
  const me = edKey()
  const ahead = Date.now() + 120000 // another joiner's clock ahead of ours
  const node = setup({ records: [record(1, 1001), record(2, ahead - 5), record(3, ahead)] })
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, invite })
  assert.deepEqual(node.state.pushed.map((x) => x.timestamp), [ahead + 1])
  g.close()
})

test('join: more records ahead of our clock than one page: the whole roster decides', async () => {
  const me = edKey()
  const ahead = Date.now() + 120000
  const node = setup({ records: [record(1, ahead - 2), record(2, ahead - 1), record(3, ahead)], perPage: 2 })
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, invite })
  assert.deepEqual(node.state.pushed.map((x) => x.timestamp), [ahead + 1], 'after the newest, not the first page')
  g.close()
})

test('join: refused as covered by the checkpoint (our clock behind), it reads the roster and lands after it', async () => {
  const me = edKey()
  const ahead = Date.now() + 120000 // node clock / checkpoint ahead of the browser clock
  const node = setup({ cpTimestamp: ahead })
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, invite })
  assert.equal(node.state.pushed.length, 2)
  assert.ok(node.state.pushed[0].timestamp <= ahead, 'first try dated now')
  assert.equal(node.state.pushed[1].timestamp, ahead + 1, 'after the checkpoint')
  g.close()
})

test('publish: not dated before our own join when our clock is behind, unless nodes would refuse that date', async () => {
  for (const [ahead, dated] of [[60000, true], [240000, false]]) {
    const node = setup({ records: [record(1, Date.now() + ahead)] })
    const sent = []
    node.raw['/meshsub/1.1.0'] = async (s) => { for (;;) for (const raw of unpb(await s.lp())[2] || []) sent.push(JSON.parse(dec(unpb(raw)[2][0]))) }
    const key = edKey().seed
    let last = 0
    // the second time the node already lists us: nothing is pushed, and the dates come from the node
    for (const again of [false, true]) {
      sent.length = 0
      const g = await join({ addr: node.addr, groupId: GROUP, key, invite })
      assert.equal(node.state.pushed.length, 1)
      const joined = node.state.pushed[0].timestamp
      const ids = await Promise.all([1, 2, 3].map(() => g.publish('t/a', 'hello'))) // the same words, at once
      for (let i = 0; i < 200 && sent.length < 3; i++) await tick()
      assert.equal(new Set(ids).size, 3, 'three messages')
      const dates = ids.map((id) => sent.find((m) => m.id === id).timestamp)
      assert.ok(dates[0] < dates[1] && dates[1] < dates[2], 'in order')
      if (dated) assert.equal(dates[0], again ? last + 1 : joined, `after the join, again: ${again}`)
      else assert.ok(Math.abs(dates[0] - Date.now()) < 30000, 'our own clock')
      last = dates[2]
      node.state.messages.push(...sent)
      g.close()
    }
  }
})

/** a node that lists `me` since a join dated `ahead` ms from now; sent: the messages published to it */
function listed (me, ahead, messages = []) {
  const joined = Date.now() + ahead
  const node = setup({ members: [memberOf(me.pub)], records: [{ ...record(1, joined), subject: { member_id: memberOf(me.pub) } }], messages })
  const sent = []
  node.raw['/meshsub/1.1.0'] = async (s) => { for (;;) { const r = unpb(await s.lp()); if (r[1]) node.subscribed = true; for (const raw of r[2] || []) sent.push(JSON.parse(dec(unpb(raw)[2][0]))) } }
  const dateOf = async (id) => {
    for (let i = 0; i < 200 && !sent.some((m) => m.id === id); i++) await tick()
    return sent.find((m) => m.id === id).timestamp
  }
  return { node, joined, dateOf, sent }
}
const mine = (me, timestamp) => sign('message/v2', { version: 2, group_id: GROUP, author: { entmoot_pubkey: b64(me.pub), member_id: memberOf(me.pub), peer_id: 'x' }, timestamp, topics: ['t/a'], content: b64(Buffer.from('hello')), roster_head: CP }, me.seed)

test('join: what we wrote last is asked for before we subscribe, and a node that fails or never answers does not stop the join', async () => {
  const { lookupMs } = clock
  clock.lookupMs = 100
  try {
    for (const [answer, reported] of [
      [(req, normal) => normal(req), null],
      [(req) => ({ version: 2, request_id: req.request_id, error: 'unavailable' }), /unavailable/],
      [() => new Promise(() => {}), /in time/]
    ]) {
      const me = edKey()
      const { node, joined, dateOf } = listed(me, 60000)
      const normal = node.handlers['/entmoot/history/2']
      const early = []
      node.handlers['/entmoot/history/2'] = (req) => { early.push(!!node.subscribed); return answer(req, normal) }
      const errors = []
      const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e.message) })
      assert.deepEqual(early, [false], 'asked once, before subscribing')
      assert.equal(errors.length, reported ? 1 : 0)
      if (reported) assert.match(errors[0], reported)
      assert.equal(await dateOf(await g.publish('t/a', 'hello')), joined)
      g.close()
    }
  } finally { clock.lookupMs = lookupMs }
})

test('join: a connection lost while we ask what we wrote last fails the join', async () => {
  const me = edKey()
  const { node } = listed(me, 60000)
  node.handlers['/entmoot/history/2'] = () => { node.pc.connectionState = 'failed'; node.pc.onconnectionstatechange(); return new Promise(() => {}) }
  const joining = join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror () {} })
  await assert.rejects(Promise.race([joining, new Promise((resolve) => setTimeout(resolve, 3000))]), /connection closed/)
})

test('join: near the 2 minute limit it goes on after our newest message a node still accepts a successor of', async () => {
  const me = edKey()
  const { node, joined, dateOf } = listed(me, 118000)
  node.state.messages.push(await mine(me, joined), await mine(me, joined + 1000), await mine(me, joined + 4000))
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  assert.equal(await dateOf(await g.publish('t/a', 'hello')), joined + 1001)
  g.close()
})

test('publish: no date is used twice once our messages fill the 5 s after the join', async () => {
  const me = edKey()
  const { node, joined, dateOf } = listed(me, 60000)
  node.state.messages.push(await mine(me, joined), await mine(me, joined + 4998))
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  const dates = []
  for (let i = 0; i < 4; i++) dates.push(await dateOf(await g.publish('t/a', 'hello')) - joined)
  assert.deepEqual(dates, [4999, 5000, 5001, 5002])
  g.close()
})

test('publish: waits rather than send a date 2 minutes ahead of our clock', async () => {
  const me = edKey()
  const { node, joined, dateOf } = listed(me, 60000)
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  const { now } = Date; const { timer } = clock
  let at = joined - 119999
  try {
    Date.now = () => at
    clock.timer = (ms, fn, kind) => kind === 'future' ? (at += ms, queueMicrotask(fn), () => {}) : timer(ms, fn, kind)
    for (let i = 0; i < 3; i++) {
      const date = await dateOf(await g.publish('t/a', 'hello'))
      assert.equal(date, joined + i)
      assert.ok(date - at < 120000, `message ${i} is dated ${date - at} ms ahead`)
    }
  } finally { Date.now = now; clock.timer = timer }
  g.close()
})

test('publish: a message that waits carries the content it was called with', async () => {
  const me = edKey()
  const { node, joined, dateOf, sent } = listed(me, 60000)
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  const { now } = Date; const { timer } = clock
  const content = enc('mine')
  let at = joined - 119999; let waited = 0
  try {
    Date.now = () => at
    clock.timer = (ms, fn, kind) => kind === 'future' ? (waited++, at += ms, content.fill(0), queueMicrotask(fn), () => {}) : timer(ms, fn, kind)
    await g.publish('t/a', 'first')
    const id = await g.publish('t/a', content)
    await dateOf(id)
    assert.equal(waited, 1)
    assert.equal(dec(unb64(sent.find((m) => m.id === id).content)), 'mine')
  } finally { Date.now = now; clock.timer = timer }
  g.close()
})

test('publish: no date is used twice after our clock ran ahead and is set back', async () => {
  const me = edKey()
  const { node, joined, dateOf } = listed(me, 60000)
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  assert.equal(await dateOf(await g.publish('t/a', 'hello')), joined)
  const { now } = Date
  try {
    Date.now = () => now() + 180000
    await g.publish('t/a', 'hello')
  } finally { Date.now = now }
  assert.equal(await dateOf(await g.publish('t/a', 'hello')), joined + 1)
  g.close()
})

test('join: a history stream that never opens is given up too', async () => {
  const { lookupMs } = clock
  clock.lookupMs = 100
  try {
    const me = edKey()
    const { node } = listed(me, 60000)
    const answer = node.handlers['/entmoot/membership/1']
    let asked
    node.handlers['/entmoot/membership/1'] = (req) => { node.holdNext(); asked = node.channels.length; return answer(req) }
    const errors = []
    const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e.message) })
    assert.match(errors.join(), /in time/)
    assert.equal(node.channels[asked].client.readyState, 'closed', 'its channel is closed')
    g.close()
  } finally { clock.lookupMs = lookupMs }
})

test('join: goes on after our newest message it can follow, not one dated far ahead', async () => {
  const me = edKey()
  const { node, joined, dateOf } = listed(me, 60000)
  node.state.messages.push(await mine(me, joined), await mine(me, joined + 1), await mine(me, joined + 30000), await mine(me, joined + 240000))
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  assert.equal(await dateOf(await g.publish('t/a', 'hello')), joined + 2)
  g.close()
})

test('publish: dated by our clock again once it ran fast and is corrected', async () => {
  const me = edKey()
  const { node, dateOf } = listed(me, -1000)
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  const now = Date.now
  let fast
  try {
    Date.now = () => now() + 60000
    fast = await g.publish('t/a', 'hello')
  } finally { Date.now = now }
  assert.ok(await dateOf(fast) - Date.now() > 30000, 'written on the fast clock')
  const next = await dateOf(await g.publish('t/a', 'hello'))
  assert.ok(Math.abs(next - Date.now()) < 10000, 'our own clock')
  assert.ok(await dateOf(await g.publish('t/a', 'hello')) > next, 'in order')
  g.close()
})

test('join: any refusal gets one retry after the whole roster (old nodes do not say stale), then is reported', async () => {
  const me = edKey()
  const node = setup()
  node.handlers['/entmoot/membership-push/1'] = (req) => { node.state.pushed.push(req.record); return { version: 1, request_id: req.request_id, error: 'malformed', reason: 'invite exhausted' } }
  await assert.rejects(join({ addr: node.addr, groupId: GROUP, key: me.seed, invite }), /invite exhausted/)
  assert.equal(node.state.pushed.length, 2)
})

test('join: a refused push is the error reported when the roster for the retry cannot be read', async () => {
  const me = edKey()
  const node = setup()
  const answer = node.handlers['/entmoot/membership/1']
  // the small asks (a sequence past every checkpoint) are answered; a roster walk with the invite is refused
  node.handlers['/entmoot/membership/1'] = (req) => req.capability && !(req.have_sequence > 0) ? { version: 1, request_id: req.request_id, error: 'unavailable' } : answer(req)
  node.handlers['/entmoot/membership-push/1'] = (req) => { node.state.pushed.push(req.record); return { version: 1, request_id: req.request_id, error: 'malformed', reason: 'invite exhausted' } }
  await assert.rejects(join({ addr: node.addr, groupId: GROUP, key: me.seed, invite }), /invite exhausted/)
  assert.equal(node.state.pushed.length, 1)
})

test('join and connect read no roster: one small membership answer each, however big the group', async () => {
  const me = edKey()
  const many = Array.from({ length: 40 }, (_, i) => record(i + 1, 1000 + i))
  const node = setup({ cpMembers: many.map((r) => r.subject.member_id), records: many, perPage: 4 })
  const served = []
  const answer = node.handlers['/entmoot/membership/1']
  const asked = []
  node.handlers['/entmoot/membership/1'] = (req) => { const res = answer(req); asked.push(req); served.push(res); return res }
  let reconnected
  const back = new Promise((resolve) => { reconnected = resolve })
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, invite, onreconnect: () => reconnected() })
  assert.equal(node.state.pushed.length, 1, 'dated now: accepted at once')
  assert.deepEqual(served.map((s) => [s.error, s.checkpoints?.length ?? 0, s.records?.length ?? 0]),
    [['unauthorized', 0, 0], [undefined, 0, 0], [undefined, 0, 0]], 'not a member yet, records ahead of us (none), a member')
  assert.equal(g.rosterHead, CP)
  node.pc.connectionState = 'failed'; node.pc.onconnectionstatechange()
  await back
  assert.equal(served.length, 4)
  assert.deepEqual([asked[3].have_checkpoint, served[3].checkpoints, served[3].records?.length ?? 0], [CP, undefined, 0], 'a reconnect names the head it has')
  assert.equal((await g.roster()).records.length, 41, 'g.roster() still walks it all')
  g.close()
})

test('join closes the connection when it fails after dialing', async () => {
  const node = setup()
  await assert.rejects(join({ addr: node.addr, groupId: GROUP, key: edKey().seed }))
  assert.equal(node.closed, true)
})

test('history: follows truncated bodies replies (has_more) to the end', async () => {
  const me = edKey()
  const messages = await Promise.all([0, 1, 2, 3, 4].map((i) => msg(i)))
  const node = setup({ members: [memberOf(me.pub)], messages })
  node.bodies = (req) => ({ version: 2, request_id: req.request_id, messages: messages.filter((m) => req.ids.includes(m.id)).slice(0, 2), has_more: req.ids.length > 2 })
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  const h = await g.history('#', 50)
  assert.deepEqual(h.map((m) => m.text), ['m0', 'm1', 'm2', 'm3', 'm4'])
  g.close()
})

test('history: drops bodies from another group or not requested', async () => {
  const me = edKey()
  const mine = await msg(0)
  const foreign = await msg(1, b64(new Uint8Array(32).fill(9)))
  const unasked = await msg(2)
  const node = setup({ members: [memberOf(me.pub)], messages: [mine] })
  node.bodies = (req) => ({ version: 2, request_id: req.request_id, messages: [mine, foreign, unasked] })
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  assert.deepEqual((await g.history('#', 50)).map((m) => m.id), [mine.id])
  g.close()
})

test('history: restarts listing after snapshot_expired', async () => {
  const me = edKey()
  const messages = [await msg(0)]
  const node = setup({ members: [memberOf(me.pub)], messages })
  const list = node.handlers['/entmoot/history/2']
  let first = true
  node.handlers['/entmoot/history/2'] = (req) => {
    if (req.mode === 'list' && first) { first = false; return { version: 2, request_id: req.request_id, ids: ['stale'], error: 'snapshot_expired', snapshot_changed: true } }
    return list(req)
  }
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  assert.deepEqual((await g.history('#', 50)).map((m) => m.text), ['m0'])
  g.close()
})

/** a gossipsub RPC publishing message m on the group's topic, framed as the node sends it */
const gossip = async (m) => lp(pb([[2, pb([[2, enc(JSON.stringify(m))], [4, await pubsubTopic(GROUP)]])]]))
const until = async (fn) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise((resolve) => setTimeout(resolve, 5)) }

test('live: node-published messages arrive; a throwing handler or a bad RPC does not stop delivery', async () => {
  const me = edKey()
  const node = setup({ members: [memberOf(me.pub)] })
  const errors = []
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e) })
  const got = []
  g.on('t/#', (m) => { got.push(m.text); if (m.text === 'm1') throw Error('handler bug') })
  const st = await node.pc.openToClient('/meshsub/1.1.0')
  st.write(await gossip(await msg(1)))
  await until(() => errors.length)
  st.write(lp(Uint8Array.of(0x0a, 5, 1))) // an RPC that fails to decode
  await until(() => errors.length > 1)
  st.write(await gossip(await msg(2)))
  await until(() => got.length > 1)
  assert.deepEqual(got, ['m1', 'm2'])
  assert.deepEqual(errors.map((e) => e.message), ['handler bug', 'pb truncated'])
  g.close()
})

test('live: a failure inside verification is reported, not dropped as an unverified message', async () => {
  const me = edKey()
  const node = setup({ members: [memberOf(me.pub)] })
  const errors = []
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed, onerror: (e) => errors.push(e) })
  g.on('#', () => {})
  const st = await node.pc.openToClient('/meshsub/1.1.0')
  const m = await msg(3)
  const s = crypto.subtle; const orig = s.digest
  // the message id hash is fine; the hash inside signature verification fails (SHA-512)
  s.digest = function (alg, ...a) { return alg === 'SHA-512' ? Promise.reject(new DOMException('injected', 'OperationError')) : orig.call(this, alg, ...a) }
  try {
    st.write(await gossip(m))
    await until(() => errors.length)
  } finally { s.digest = orig }
  assert.equal(errors[0]?.name, 'OperationError')
  g.close()
})

test('publish refuses topics Go would not accept', async () => {
  const me = edKey()
  const node = setup({ members: [memberOf(me.pub)] })
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  for (const t of ['a\ud800b', 'a b', 'a//b', 'a/+', '#', '']) await assert.rejects(g.publish(t, 'x'), /topic/, JSON.stringify(t))
  await g.publish('a/b', 'x')
  g.close()
})

test('join fails with the browser requirement when native Ed25519 is missing', async () => {
  const node = setup()
  const s = crypto.subtle; const orig = s.importKey
  s.importKey = function (...a) { if (a.includes('Ed25519')) return Promise.reject(new DOMException('Unrecognized algorithm name', 'NotSupportedError')); return orig.apply(this, a) }
  try {
    await assert.rejects(join({ addr: node.addr, groupId: GROUP, key: edKey().seed, invite }), /needs native WebCrypto Ed25519 and X25519 \(Chrome\/Edge 137\+, Firefox 130\+, Safari 17\+\)/)
  } finally { s.importKey = orig }
})

test('conn.stream opens nothing on a signal that is already aborted', async () => {
  const node = setup(); const me = edKey()
  const conn = await dial(node.addr, me.seed, me.pub, {})
  const before = node.channels.length
  await assert.rejects(conn.stream('/nope/1', undefined, AbortSignal.abort(Error('too late'))), /too late/)
  assert.equal(node.channels.length, before)
  conn.close()
})

test('conn.stream closes the channel when the protocol is refused', async () => {
  const node = fakeNode()
  const me = edKey()
  const conn = await dial(node.addr, me.seed, me.pub, {})
  await assert.rejects(conn.stream('/nope/1'), /refused/)
  await tick()
  assert.equal(node.channels.at(-1).client.readyState, 'closed')
  conn.close()
})

/** A member joined against a node that records every gossipsub RPC the client sends, decoded. */
async function liveClient () {
  const me = edKey()
  const node = setup({ members: [memberOf(me.pub)] })
  const sent = []
  node.raw['/meshsub/1.1.0'] = async (s) => { for (;;) sent.push(unpb(await s.lp())) }
  const g = await join({ addr: node.addr, groupId: GROUP, key: me.seed })
  await until(() => sent.length)
  return { g, node, sent, topic: await pubsubTopic(GROUP), toClient: await node.pc.openToClient('/meshsub/1.1.0') }
}
const subscription = (topic, on = true) => pb([[1, on], [2, topic]])
/** the topics a client RPC subscribes to and GRAFTs */
const subsAndGrafts = (rpc) => ({
  subscribe: (rpc[1] || []).map((s) => unpb(s)).filter((s) => s[1]?.[0]).map((s) => dec(s[2][0])),
  graft: (rpc[3] || []).flatMap((c) => (unpb(c)[3] || []).map((x) => dec(unpb(x)[1][0])))
})

test('live: the node re-announcing our topic gets SUBSCRIBE and GRAFT again', async () => {
  // A page that went away without closing leaves the node an older connection with our peer id. When that
  // one dies, the node drops the subscription we sent on this connection and announces its own again.
  const { g, sent, topic, toClient } = await liveClient()
  assert.deepEqual(sent.map(subsAndGrafts), [{ subscribe: [topic], graft: [topic] }])
  toClient.write(lp(pb([[1, [subscription('/entmoot/group/2/other'), subscription(topic)]]])))
  await until(() => sent.length > 1)
  assert.deepEqual(sent.map(subsAndGrafts), [{ subscribe: [topic], graft: [topic] }, { subscribe: [topic], graft: [topic] }])
  g.close()
})

test('live: no re-subscribe on messages or gossip or other topics or unsubscribes', async () => {
  const { g, sent, topic, toClient } = await liveClient()
  toClient.write(await gossip(await msg(4)))
  toClient.write(lp(pb([[1, [subscription('/entmoot/group/2/other'), subscription(topic, false)]]])))
  toClient.write(lp(pb([[3, pb([[1, pb([[1, topic], [2, new Uint8Array(32).fill(9)]])]])]]))) // IHAVE → one IWANT
  await until(() => sent.length > 1)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(sent.filter((r) => subsAndGrafts(r).subscribe.length || subsAndGrafts(r).graft.length).length, 1)
  assert.equal(sent.length, 2, 'the initial SUBSCRIBE+GRAFT and the IWANT')
  g.close()
})
