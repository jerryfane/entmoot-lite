# entmoot-lite

A browser client for [Entmoot](https://github.com/jerryfane/entmoot) groups with no dependencies. It connects
straight to an `entmootd` node over libp2p **WebRTC-direct**, with no signaling server, relay or CDN. It is one
ES module, small enough to go inside a Bitcoin inscription, and it runs inside ord's
`<iframe sandbox="allow-scripts">` under ord's content CSP: an opaque origin with no storage, no Workers and no WASM.

| file | raw | brotli |
|---|---|---|
| `dist/entmoot-lite.js` (the whole client) | 18.0 KB | **7.3 KB** |

The budget is 30 KB brotli. `npm run size` fails the build above it. For comparison, the js-libp2p probe this replaces
was 132 KB brotli.

## API

```js
import { join } from './entmoot-lite.js'

const g = await join({
  addr: '/ip4/…/udp/…/webrtc-direct/certhash/u…/p2p/12D3KooW…', // node's address, e.g. invite.allowed_multiaddrs
  groupId: 'bLF0…=',                                          // base64 group id
  key,                                                         // 32-byte Ed25519 seed (Uint8Array or base64), never stored
  invite,                                                      // target-bound invite JSON for this key; omit if already a member
  onerror,                                                     // optional: errors in live processing (default console.error)
  onreconnect                                                  // optional: called when a dropped connection is back
})
g.on('world/#', (msg) => console.log(msg.text, msg))   // live, verified; "+" / "#" topic wildcards
await g.publish('world/chat', 'hello')                 // signs + gossips; resolves with the message id
const last = await g.history('world/#', 20)            // newest 20 stored messages, verified, oldest first
g.close()
```

- `msg` is the Entmoot message JSON (`id`, `author`, `timestamp`, `topics`, `content`, `roster_head`, `signature`, …)
  plus `text`, the content decoded as UTF-8.
- `g.me` holds `{entmoot_pubkey, member_id, peer_id}`.
- `g.rosterHead` is the checkpoint id that new messages cite.
- `g.roster()` returns the raw `/entmoot/membership/1` reply.
- `g.conn.version` is the WebRTC-direct ufrag scheme that was used (1 or 2). `g.conn` is null while reconnecting.
- **Reconnect.** If the connection to the node drops, the client dials again by itself, with the same key and
  without the invite.
  - **Backoff:** it waits 1, 2, 5 and 10 s before the first four attempts, then 30 s between attempts.
  - **Drop detection:** a failed or closed WebRTC connection, or a libp2p ping (`/ipfs/ping/1.0.0`, every 15 s)
    that gets no answer within 10 s. The ping is what notices a restarted node: the new process answers ICE on the
    same port, so the old connection still looks connected.
  - **Lost gossip:** the node sends gossip on a stream it opens to us and opens a new one when that stream dies.
    But go-libp2p-pubsub drops a peer for good, with its connection still up, once reopening that stream fails.
    Pings still pass, so the page would stay connected and get no live messages. So when the node's gossip
    stream has ended and no new one comes within 20 s, `onerror` gets `code: 'gossip_lost'` and the client
    connects again. A node that has not opened its gossip stream yet is not treated as lost. Not in feed mode:
    live messages come over the feed there, and the node still takes publishes from a peer it dropped.
  - **Lost subscription:** a node that lost or never took our SUBSCRIBE keeps the connection and its gossip
    stream but sends nothing on our topic, and nothing reports it. A subscribed peer gets messages or IHAVEs while
    the group is active, so after 30 s with neither on the connection (checked at each ping) the client sends
    SUBSCRIBE again. The node ignores a repeated SUBSCRIBE; an idle group costs one small RPC per 30 s. No GRAFT
    with it: a GRAFT inside the backoff of a PRUNE renews that backoff. Not in feed mode.
  - **Lost gossip stream to the node:** our SUBSCRIBE and publishes go on one stream we open to the node, and
    go-libp2p-pubsub drops our subscription when that stream ends, with the connection still up; what we write
    after that goes nowhere. So when the node ends it, the client opens a new one on the same connection,
    subscribes on it, and `onerror` gets `code: 'subscription_lost'` with `cause`, the stream's error:
    `stream reset` when the node reset it, otherwise how the channel ended (`channel closed` without a reset).
    Until the new stream is up, `publish` rejects with `offline` although `connected` stays true, and no
    `onreconnect` follows. A replacement that ends within 30 s of opening means the node keeps refusing it:
    the client connects again. Streams that fail because their connection is going away count as a reconnect.
  - **Attempt deadline:** each attempt (dial, membership, subscription) gets 30 s, and the dial's own timeout is
    clamped under it. An attempt that runs out is aborted: its RTCPeerConnection is closed, during the dial too,
    before the next attempt dials. So a node that accepts the connection but never answers can't stall it.
  - **Back online:** it subscribes again, then delivers once, oldest first, every stored message from up to 30 s
    before the drop that it never delivered (`msg.late === true`), however many there are. Then it calls
    `onreconnect()`.
  - **While it is down:** `g.connected` is false, and `publish()` and `history()` reject with `e.code === 'offline'`.
    A `publish()` whose connection drops while it signs also rejects with `offline`; it never resolves unsent.
  - **Another session with the same key** (a second tab or agent): the node keeps one connection per key and closes
    the older one, so two such pages would knock each other off forever. After 3 drops within 60 s of connections
    that lived less than 30 s, the client reports `code: 'contended'` to `onerror` (once) and sets `g.contended`.
    It keeps reconnecting, but only after 60 s and then every 5 min, until a connection lasts 30 s. The same pattern
    can come from a flaky network, so the client never stops for good on it.
  - **Same key in another tab of this browser:** each connection announces itself on a `BroadcastChannel` named
    from a hash of the public key (never the seed), with when its session started. A page that has been connected
    hears a NEWER session of its key (started later) and stops for good, also while it is in backoff or mid-attempt
    (the work is cancelled); announcements of older sessions are ignored, so the newer tab always keeps the key:
    `onerror` gets `code: 'replaced'`, `g.stopped` is set, and `publish()` rejects with it. This only works where
    the pages share an origin: an inscription opened top-level (e.g. on ordinals.com) shares it with the site's
    other tabs. Inside ord's `<iframe sandbox="allow-scripts">` the origin is opaque, the pages can't hear each
    other, and only the 'contended' hint applies. Where `BroadcastChannel` is missing or blocked, it is skipped.
    The node gives no "replaced" signal (a second device with the key looks like any other drop).
  - **Gives up** only on `g.close()`, on 'replaced' (above), or if the node says the key was removed from the group
    (`not_member`, reported to `onerror`). A node that only answers `unauthorized` is asked again: one that is
    starting can say that to a member. A key that was removed some time ago can get `unauthorized` too, once the
    node no longer keeps the removal record; it is then retried every 30 s until `g.close()`.
  - **`g.close()`** stops everything: no reconnect, an attempt in progress is aborted and its connection closed
    (even mid-dial), and no timers are left behind.
  - Each failed attempt is reported to `onerror`.
- `onerror(e)` receives errors that happen while live traffic is processed: a throwing `on()` handler, an RPC that
  fails to decode, or a failure inside the client. Delivery continues afterwards. A message that fails its signature
  check is not an error and is dropped quietly, but a check that cannot run (for example a broken WebCrypto) is
  reported rather than read as "unverified".

**Inlining it in a page** (an inscription is one file): put the module in `<script type=module>`, or import it from
a `blob:` URL.
- **Classic `<script>` also works:** if the page turns it into a classic `<script>` by dropping the final `export`,
  the client's internals stay inside one function scope. Only `EL` (and `join`/`match`/`verify` if the `export`
  line is kept as a declaration) becomes page-visible.
- **Why this matters:** an earlier build put every minified internal at the top level. A page that set
  `window.G = group` overwrote one of them, and every signature check then failed quietly, so no live messages or
  history came through.

The key and the invite are passed in, and the client never stores them. One Ed25519 key serves as the libp2p
identity, the Entmoot author key and the member id, the same as in `entmootd`.

### Feed mode

For a large group, join in **feed mode**: the node sends only the messages matching your topic patterns, so
the browser receives and verifies only those.

```js
const g = await join({ addr, groupId, key, invite, feed: ['world/r/3/+'], ondropped: (n) => console.warn(n) })
g.on('world/#', (msg) => draw(msg))       // on() still filters what reaches each handler
g.feed(['world/r/3/+', 'world/r/4/+'])    // replace the patterns (the player moved); [] stops the feed
const around = await g.recent(['world/r/4/+'], 64) // newest 64 matching stored messages, verified, oldest first
await g.publish('world/r/4/move', '…')   // publishing is unchanged
```

- **`feed`:** an array of up to 64 topic patterns, or `true` to start without one and call `g.feed()` later.
  Anything else (a single string, say) makes `join()` throw. Without the option the client subscribes to the
  whole group, as before, and `g.feed()` throws.
- **Live messages:** they come over `/entmoot/feed/1` instead of a GossipSub subscription. The client still opens
  the gossip stream, but only to publish on it. The node needs entmoot#320 (Entmoot v1.5.110 or later).
- **`g.feed(patterns)`** sends the new patterns on the open feed stream. The node applies at most one change per
  second; a later one waits.
- **Falling behind:** a node keeps 256 messages queued per feed. If the page reads too slowly, it drops the oldest
  and says how many. The client then calls `ondropped(n)` and delivers, late (`msg.late === true`), the messages
  among the newest 256 matching ones that it never delivered. A message older (by its timestamp) than the
  pattern that matches it (when `join()` or `g.feed()` first asked for that pattern; a pattern kept across
  `g.feed()` calls keeps its time) is history, not a missed live message: ask `g.recent()` for those. A burst of
  notices runs one refill at a time, plus at most one more after it.
- **Reconnect:** the feed opens again on the new connection with the current patterns. The catch-up asks for the
  newest 256 matching messages (history mode `recent`) instead of listing the whole group history, with the
  same per-pattern rule on top of its own 30 s window.
- **A dropped connection** fails every request still waiting on it (`connection closed`), since a closed
  RTCPeerConnection does not close its data channels; so no refill, `recent()` or `history()` waits forever.
- **`g.recent(patterns, n = 64)`** works in either mode. `n` is taken as 1 to 256. The array's `more` is true
  when the node stopped looking before it had `n` (its search over a large group is bounded to the newest 16,384
  messages, and its answer to 384 KiB): older matches may exist. It returns at most the newest
  `n` messages of this group whose signature verifies and whose topics match `patterns`.
- **Checks:** feed messages too must match the current patterns, besides the group and the signature; ones for
  patterns just replaced are dropped.
- **Errors:** a feed the node refuses (for example a 5th feed of one peer on a group) reaches `onerror`; live
  delivery then stops until `g.feed()` is called again or the connection is made again. A malformed line is
  reported to `onerror` and skipped; the feed goes on.

## What it implements

Only what Entmoot needs, in `src/`:

- **`webrtc.js`**: the WebRTC-direct dialer.
  - It infers the server's SDP answer from the multiaddr, using go-libp2p's `serverSDP` template.
  - ICE ufrag, spec v1: the `libp2p+webrtc+v1/<rand>` ufrag/pwd munge.
  - ICE ufrag, spec v2: if the browser refuses a munged SDP (Chromium's `WebRTC-NoSdpMangleUfrag`), the client keeps
    its own credentials and puts its ICE password in the server ufrag as `libp2p+webrtc+v2/<pwd>`. go-libp2p ≥ v0.49
    accepts both.
  - The Noise prologue is `libp2p-webrtc-noise:` ‖ our DTLS fingerprint multihash ‖ the server certhash.
  - libp2p streams map one-to-one onto data channels, framed as varint-prefixed protobuf `{flag, message}` with
    FIN/FIN_ACK/STOP_SENDING/RESET. No yamux is needed. The two halves of a stream close independently, and a peer's
    RESET ends only our read half. Text (non-binary) messages, frames above the 16 KiB WebRTC message limit,
    overlong varints and malformed protobuf end the stream with an error before anything is allocated for them.
  - multistream-select 1.0.0, in both directions.
- **`noise.js`**: `Noise_XX_25519_ChaChaPoly_SHA256`. The browser is the responder, as the WebRTC spec requires. It
  checks the libp2p static-key signature and that the remote key matches the `/p2p/` peer id. It refuses short
  handshake messages and low-order X25519 keys (an all-zero shared secret).
- **`crypto.js`**:
  - **Operations on secret keys:** Ed25519 signing and X25519 key generation/agreement run only on the browser's
    native WebCrypto Ed25519/X25519. There is no JS fallback for secret keys.
    - **Missing support:** if the browser lacks either algorithm (WebCrypto reports `NotSupportedError`), `join()`
      fails with "entmoot-lite needs native WebCrypto Ed25519 and X25519 (Chrome/Edge 137+, Firefox 130+,
      Safari 17+)".
    - **Other WebCrypto errors** (e.g. `OperationError`) propagate unchanged.
  - **Ed25519 verify:** always the JS implementation, cofactorless and rejecting non-canonical S like Go, so that
    every browser accepts exactly what Go accepts. Verifying involves no secret.
  - **ChaCha20-Poly1305** (RFC 8439): in JS.
  - **SHA-256, SHA-512 and HMAC:** come from WebCrypto.
- **`pb.js`**: a hand-written protobuf encoder/decoder (varint and length-delimited fields only). Clients:
  - identify: answered, advertising `/meshsub/1.1.0`; without it GossipSub never adds us as a peer;
  - the gossipsub RPC: SUBSCRIBE, GRAFT, PUBLISH with a StrictSign signature, and IWANT in reply to IHAVE.
- **`entmoot.js`**:
  - Go `canonical.Encode`, including Go's handling of lone UTF-16 surrogates, which become U+FFFD;
  - message ids and signatures, both v2 (`entmoot/message/v2\0`) and legacy v0 (no prefix, no member id);
  - roster record signing (`entmoot/membership-record/v3\0`);
  - member id, and the topic name `/entmoot/group/2/<b64url sha256("entmoot/topic/v2\0"‖gid)>`;
  - the pubsub message id `sha256("entmoot/pubsub-envelope/v2\0"‖data)`;
  - topic patterns, and Go's `ValidTopic` for publishing.
- **`index.js`**: `join()` uses these Entmoot protocols:
  - `/entmoot/membership/1`: membership and the canonical head; the whole roster (checkpoint and record pages
    walked to completion) only for `g.roster()` and the stale-join retry.
    - **Am I a member?** The client asks without the invite, on every connect. The node answers a capability-less
      request only for a key that its own roster projection counts as a member (joins, rekeys, removals, bans: Go's
      rules exactly), so the client does not fold the roster itself. The request names a checkpoint sequence past
      any the node has and a record cursor past every record, so the answer carries neither: its size does not
      grow with the roster, which in an open group with a fresh key per visit gains a member on every visit. A
      reconnect also names the head it already has, so the node only reads the records after it.
  - `/entmoot/membership-push/1`: a self-signed `join` record carrying the invite, exactly as `entmootd join` sends
    it.
    - **Timestamp:** above every record the node holds, like the node's own record writer
      (`membership/group.go`): the node keeps every record it does not refuse and projects them in timestamp order,
      so an earlier join could sort before a removal, a revocation or another join on the same invite. Records
      dated before now are below it anyway, so the client asks only for records dated after now (other clocks ahead
      of ours), and reads the whole roster only when those overflow a page.
    - **Retry:** the node also refuses a record its canonical checkpoint covers, which happens when the browser
      clock is behind the node's. Nodes say so only in prose (and before v1.5.95 not at all), so after any refused push
      the client reads the whole roster with the invite and pushes once more, above the checkpoint and every
      record. If that is refused too, the refusal is reported.
    - **Messages after it:** nodes refuse a stored message dated before its author's join, so while our clock is
      behind the join's date, messages are dated from that date on, each at least 1 ms after the one before. Not
      when the date is 2 minutes or more ahead of our clock: nodes refuse messages dated that far ahead of theirs,
      and we only know ours. So a browser whose clock is 2 minutes or more behind still has its messages refused
      from history until the join is less than 2 minutes ahead of its clock. While our clock is behind the join, a
      later `join()` with the same key goes on after our newest message among the last 256 the node has stored; if
      the node does not say which that is within 10 s, `onerror` gets the reason and the join goes on without it.
      The next message follows the previous one only if that is less than 5 s past the present, or past the join
      while our clock is behind it; one further ahead was most likely dated by a clock since corrected. A session
      uses no date twice; when the next free one is 2 minutes ahead, `publish()` waits until it is not.
    - **Confirmation:** the join counts only once the node serves us as a member.
  - `/entmoot/history/2`:
    - **`list`:** pages are walked. An expired snapshot token is dropped and the walk retried, and a changed
      snapshot restarts the walk, as in Go's keeper sync.
    - **`bodies`:** in batches of 64. A truncated reply (`has_more`) is continued with the ids not yet served.
    - **Filtering:** only bodies we asked for, belonging to this group, are kept.
    - **`recent`** (feed mode, `g.recent()`): the newest messages matching up to 64 patterns, at most 256.
  - `/entmoot/feed/1` (feed mode): one JSON request line with the patterns, another line to replace them; the
    node answers with JSON lines: `ok`, `error`, `message` or `dropped`.
  - GossipSub on the group topic. We subscribe only once we are on the roster, because the node drops SUBSCRIBEs
    from non-members. The browser therefore receives live messages right after an invite join, with no reconnect
    (compare entmoot#247). Whenever the node announces its subscription to the group topic again (it re-added our
    peer id as a gossipsub peer), we send SUBSCRIBE and GRAFT again; see Limits, "Reload with the same key".
  - **Cleanup:** if `join()` fails after dialing, it closes the connection.

Every message it delivers, from history or live, is checked:
- the id is recomputed from the canonical bytes;
- the Ed25519 signature is verified;
- the member id is re-derived from the key;
- the group id must match.

### Trust boundary

The client trusts the node it dials, which is authenticated by certhash, the Noise handshake and the peer id, for
everything a signature cannot show:
- **Authors:** it does not check that an author was a roster member when they wrote, or that `roster_head` names a
  real checkpoint.
- **Roster:** it does not verify checkpoint or record signatures, or recompute the roster.
- **v0 messages:** legacy messages are accepted on their signature alone. The node's conversion-commitment proof
  is not checked.

A dishonest node can therefore replay or withhold messages, and serve messages that are authentic but were written
by non-members. It cannot forge a message under someone else's key.

## Browser support

- **Tested:** Chromium 159 (Playwright headless), inside `<iframe sandbox="allow-scripts">` with ord's CSP and an
  opaque origin, using both WebRTC-direct v1 (munged ufrag) and v2 (`--force-fieldtrials=WebRTC-NoSdpMangleUfrag/Enabled/`).
- **Requirements:**
  - `RTCPeerConnection`, BigInt, ES2022, `String.prototype.toWellFormed`;
  - WebCrypto `subtle` with SHA-256/512, HMAC, and native **Ed25519** and **X25519**.
  - **Minimum versions** (stable, per MDN/caniuse): Ed25519 needs Chrome/Edge 137, Firefox 129, Safari 17;
    X25519 needs Chrome/Edge 133, Firefox 130, Safari 17. Together: **Chrome/Edge 137+, Firefox 130+, Safari 17+**.
    Older browsers are refused with the error above.
  - **Secure context:** `subtle` needs one. A sandboxed frame under an https page such as ordinals.com qualifies,
    and so does http://localhost.
- **Untested:** Firefox and Safari. They should satisfy the API requirements [INFERENCE]. Whether each accepts a munged
  ufrag, or how it reports refusing one, has not been checked: the v2 fallback triggers on a
  `setLocalDescription` error.

## Node requirements

`entmootd` with a webrtc-direct listener, from entmoot main with
[#252](https://github.com/jerryfane/entmoot/pull/252). With #252, `invite create` fills in the node's `/certhash` when
`-bootstrap` names this node. See Entmoot's
[Browser Peers Over WebRTC-Direct](https://github.com/jerryfane/entmoot/blob/main/docs/concepts/connectivity-profiles.md#browser-peers-over-webrtc-direct)
for the setup:

```sh
entmootd -p2p-listen /ip4/0.0.0.0/udp/4002/webrtc-direct -p2p-announce /ip4/PUBLIC_IP/udp/4002/webrtc-direct serve
entmootd invite create -group GID -target-pubkey <browser key> -bootstrap /ip4/PUBLIC_IP/udp/4002/webrtc-direct/p2p/<node peer id>
```

The dial address is the invite's `allowed_multiaddrs` entry that contains `/webrtc-direct/certhash/`.

A node can also be dialed by name: `/dns4/<name>/udp/…`. The browser resolves the name and picks the address, and
Chromium prefers IPv6 without falling back. Give the name only an A record if the node listens on IPv4 only; otherwise
the dial ends in `dial timeout`. Firefox cannot dial names, so also offer it the IP address.

## Tests

```sh
npm ci
npm test           # node:test unit tests
npm run size       # build dist/ and enforce the 30 KB brotli budget
ENTMOOTD=/path/to/entmootd E2E_DIR=/tmp/el-e2e E2E_PUBLIC_IP=<your public IPv4> npm run e2e   # browser end-to-end against a real node (see e2e/run.mjs)
```

**Unit tests** (`test/`), run by CI on every push:
- **Crypto:**
  - RFC 8032 (Ed25519), RFC 7748 (X25519), RFC 8439 (ChaCha20, Poly1305, AEAD) and RFC 4231 (HMAC) vectors;
  - cross-checks against `node:crypto` on random keys;
  - rejection of non-canonical signatures.
- **Golden data:**
  - `test/golden.json` (written by the e2e run with `E2E_GOLDEN=test/golden.json`): messages and roster
    checkpoint/records produced by a real `entmootd` (entmoot main 281b884). This includes messages the browser
    authored and the node accepted and stored. Our canonical bytes must reproduce Go's ids, Go's signatures must
    verify over them, and member ids and peer ids must match the node's.
  - `test/golden-go.json` (written by `test/gen/golden-go.go` with entmoot's own Go code): a legacy v0 message,
    and a message whose topic held a lone surrogate.
- **Native-only secret keys:**
  - signing and Noise DH go through WebCrypto Ed25519/X25519, checked against RFC vectors and `node:crypto`;
  - without native support they refuse with the browser requirement, and `join()` fails with it;
  - an injected `OperationError` propagates unchanged.
- **Wire:**
  - protobuf bytes;
  - multiaddr parsing → inferred SDP;
  - stream framing (split prefix/frame messages, chunking, FIN/FIN_ACK);
  - the Noise XX responder against an independent initiator written with `node:crypto`, including failure when the
    prologues differ.
- **Hostile peers** (`test/hostile.test.js`), where anything that could spin the thread runs in a child process
  with a deadline:
  - text (non-binary) data-channel messages, including `"2147483647"`;
  - overlong and oversized frame varints;
  - malformed protobuf and frames;
  - RESET and close-without-FIN;
  - channels that close before they open;
  - a seeded fuzz of random and mutated frames;
  - low-order and truncated Noise keys.
- **Join, membership, history and publish** (`test/join.test.js`), against a scripted fake `entmootd`
  (`test/fake-node.js`) that runs the real dialer, Noise and multistream code over in-memory data channels:
  - roster paging and rekeys;
  - join and connect reading no roster pages, however big the group, and a reconnect naming the head it has;
  - a join landing after records dated ahead of our clock, and after the whole roster when those overflow a page;
  - the retry after a refusal (above the checkpoint), and a second refusal reported;
  - messages not dated before our own join when our clock is behind, in order, also in a second `join()`, which
    asks for our last message before subscribing and goes on when the node fails or never answers;
  - messages dated by our clock again after it ran fast and is corrected;
  - cleanup when `join()` fails;
  - truncated and foreign history bodies;
  - expired snapshots;
  - topic validation;
  - closing streams that fail negotiation;
  - live delivery on the node-opened `/meshsub` stream, which continues after a throwing handler or an undecodable
    RPC; a failure inside verification reaches `onerror`.
- **Reconnect** (`test/reconnect.test.js`, `test/reconnect-clock.test.js` with a fake clock, both on
  `test/member-node.js`):
  - **Drop and recovery:** after a dropped connection, the client dials again, subscribes on the new connection,
    delivers the stored message it missed once (late), then live messages again.
  - **Lost gossip:** a node gossip stream that ends with none after it within the wait is reported
    (`gossip_lost`) and the connection made again, with live messages on the new one; one replaced in time keeps
    the connection; the wait counts from the last stream ending; a stream that came and went while connecting is
    watched from the moment the connection is up; a node that never opened one is not watched.
  - **Lost subscription:** nothing on our topic for the wait sends SUBSCRIBE (without GRAFT) again on the same
    connection, once per wait; messages or IHAVEs on our topic keep it from repeating, ones on another topic do
    not; feed mode never resubscribes.
  - **Lost gossip stream to the node:** when the node ends our stream, a new one on the same connection carries
    SUBSCRIBE and publishes (`subscription_lost` with how it ended); publish rejects `offline` while it opens;
    a replacement that ends again soon, or that the node refuses to open, makes the client connect again, one
    that lived past the window is replaced again; a connection going away is no `subscription_lost`; in feed
    mode the replacement carries publishes and no SUBSCRIBE.
  - **Timing and control:** the backoff (1, 2, 5, 10, then 30 s); offline `publish`/`history` rejecting with
    `offline`; `close()` during the backoff; a removed member giving up; a member that a
    starting node refuses connecting again; a node that stops answering pings.
  - **Review fixes:** `close()` during an attempt that is still waiting for membership; an attempt that never gets
    a membership answer is abandoned and retried; `publish()` racing a drop rejects; a catch-up of 520 messages
    delivers all of them; no timers left after `close()`; the fighting pattern backs off (60 s, 5 min) and keeps
    retrying; `close()` closes a dial in progress; an expired attempt closes its dial before the next one dials;
    a second page with the key on a (fake) `BroadcastChannel` stops the first for good, also while the first is in
    backoff, and an older session's announcement never stops the newer one; without `BroadcastChannel` the client
    keeps reconnecting; `close()` from the 'contended' callback leaves no new backoff.
- **Feed mode** (`test/feed.test.js`), against a fake node with `/entmoot/feed/1`:
  - live messages come from the feed: forged and other-group ones are dropped, a line split across frames is one
    message, no SUBSCRIBE is sent, and publishing still gossips;
  - `g.feed()` replaces the patterns on the same stream (also while it opens), `[]` stops it without an error;
  - a `dropped` notice calls `ondropped` and refills late from `recent` without repeats, nothing from before its
    pattern was asked for, and a burst of notices makes at most two fetches; a refill cut off by a dropped
    connection does not stop later ones; an error frame reaches `onerror` and ends the feed, a malformed line is
    reported and skipped, and a message outside the patterns is dropped;
  - after a reconnect the feed reopens with the current patterns and the catch-up uses `recent`, not `list`; a
    pattern kept by `g.feed()` while offline keeps its catch-up, a pattern added while offline gets none from
    before it was asked for;
  - a request waiting on a connection that drops rejects with `connection closed`;
  - `g.recent()` keeps only verified, matching messages of this group, oldest first, and asks for at most 256.
- **The built module** (`test/dist.test.js`): `dist/entmoot-lite.js` inlined as a classic script.
  - **Scope:** it adds no globals besides its API.
  - **Name clashes:** verification still passes after the page overwrites every one- and two-letter global name.

**End-to-end** (`e2e/run.mjs`):
- **Node setup:**
  - starts `entmootd` with its own data dir and UDP port 47210 (never `~/.entmoot`), and creates the identity and a
    private group on first run;
  - mints target-bound invites using the plain `-bootstrap` address;
  - reads the dial address, including the certhash, from the invite.
- **Page setup:** serves the built module with ord's CSP inside `<iframe sandbox="allow-scripts">` in headless
  Chromium.
- **Phases:**
  1. **invite**: join with an invite, read history, receive a live message that the node publishes, and publish a
     message that the node must store;
  2. **member**: the same key with no invite, as a roster member;
  3. **v2**: a fresh key, with Chromium refusing SDP munging;
  4. **reconnect**: a member page whose connection drops twice must come back on its own.
     - The page closes its own transport.
     - `entmootd` is stopped and started again. A message the node stores while the page is away arrives once,
       late.
     - After each drop, a live message from the node arrives, and a message from the page is stored.
- **Cleanup:** stops the node at the end, and writes `last-e2e.json` into the data dir.

## Membership for an inscription (design; not built yet)

A sandboxed inscription has an opaque origin and no storage, so it cannot keep a key between visits. The proposed
flow:

1. **Fresh key per visit.** The page creates an Ed25519 key in memory (`crypto.getRandomValues`). It lives only for
   that page view.
2. **Wallet attestation.** The page asks the visitor's wallet (Xverse, through its injected provider) to sign a
   BIP-322 message such as:
   `join <world> with key <pub base64> until block <h>`
   Here `<world>` is the group id (or a name bound to it), `<pub>` is the fresh key, and `<h>` is a near block height
   that caps how long the attestation is good for.
3. **Admission by a lighthouse/admin node.** The page sends `{address, message, signature, pub}` to a node that is an
   Entmoot admin of the group. The node:
   - verifies the BIP-322 signature for `address`;
   - checks that `address` currently holds an Ordibot inscription. This needs an ord index: a local `ord server`,
     queried at `/address/<addr>` or `/inscriptions` filtered by the collection's parent/ids;
   - checks that the current block is ≤ `h`;
   - mints a target-bound invite for `pub` (max_uses 1, short validity) and returns it, or applies the join record
     itself.
4. **Join.** The page calls `join({addr, groupId, key, invite})`, which is today's API. The member record names the
   per-visit key. Expiry and cleanup: the node removes or bans keys whose attestation height has passed (a `remove`
   record). A later visit gets a new key and repeats the flow.

**What the node side needs** (none of it exists yet):
- an admission endpoint the browser can reach;
- a BIP-322 verifier;
- an ord lookup for Ordibot ownership;
- admin rights in the group, to mint invites or sign records;
- a sweeper that removes expired per-visit members.

The endpoint must be reachable under ord's CSP. CSP `connect-src` blocks fetch/XHR to other origins. One way around
this is to carry admission over the same WebRTC-direct connection as a new libp2p protocol, e.g.
`/entmoot/admission/1`, which CSP does not govern.

**Unverified:**
- Whether Xverse's injected provider (`window.XverseProviders` / sats-connect) is present and usable inside an
  `<iframe sandbox="allow-scripts">` on ordinals.com: the frame has an opaque origin, and extensions may not inject
  into it or may refuse to talk to it.
- Whether the wallet popup can open from a sandbox that has no `allow-popups`.
- Whether WebRTC is allowed by every ord deployment. CSP does not cover `RTCPeerConnection` in current browsers, and
  this was tested on Chromium only.
- How the Ordibot ownership check should treat inscriptions in transit, i.e. which block height counts.

## Limits

- **One node connection.** The client talks to one node and does not mesh with other peers. If that node restarts
  or the connection drops, nothing comes in or goes out until the reconnect (see API): about 1 s after a dropped
  connection, ≤ 25 s plus the backoff after a node restart (measured 20.5 s in the e2e test). Messages from more
  than 30 s before the drop that were missed are not re-delivered; `history()` still has them.
- **Reload with the same key: up to ~35 s without live messages.** One key is one libp2p peer id. If a page goes
  away without closing its connection (crash, killed tab) and the same key joins again, the node keeps the old
  connection until it times out, and in the meantime delivers nothing live to the new page (measured 34.6–35.5 s
  on entmootd v1.5.102). When the old connection dies, the node drops the subscription the new page sent and
  announces its own again; the client then subscribes again, and live delivery resumes. Messages published to the
  group during the gap are in history, but not delivered live. A node-side fix (prefer the newest connection of a
  peer id) is pending. Before the re-subscribe, the new page got no live messages for the rest of its session.
- **History only goes one way.** The node's own `/entmoot/history/2`, `/entmoot/peer-records/1` and membership pulls
  to the browser are refused with multistream `na`. This is safe: the node skips the peer. Nothing else can catch up
  from the browser.
- **History lists every id.** `history(pattern, n)` lists every stored message id (≤ 1024 per page) before fetching
  bodies newest-first. Cost grows with the size of the group's history, not with `n`.
- **Roster is not verified locally.** Membership is the node's answer; see Trust boundary.
- **Limited gossip.** Gossip controls cover only SUBSCRIBE, GRAFT and IWANT. There is no IDONTWANT, PRUNE handling
  or peer scoring.
- **Unbounded de-duplication.** The set of message ids already seen is not bounded for the lifetime of a page.
- **Open invites are not supported.** They are redeemed over HTTP (entmoot#249). Target-bound invites work over
  libp2p.
- **The node's group policy applies to the browser too.** For example, `preset:standard` allows 6 messages/min and
  8 KB of content.

## License

MIT © Jerry Fanelli
