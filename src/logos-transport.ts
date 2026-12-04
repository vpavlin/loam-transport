// logos-transport — the app's transport API, now running over the multi-tenant broker
// seam (SharedDeliveryNode + RealNode). The PUBLIC API is byte-for-byte the same as the
// KYM-mirror transport it replaces, so sessions.ts / App.tsx are unchanged. What moved:
// the one liblogosdelivery node now lives behind an UnderlyingNode (RealNode), and
// receives are demuxed by content topic through the broker to this app's single tenant.
// Swapping RealNode for a device-wide shared-delivery service later is the only change.
// The proven bring-up (join-before-settle), the listener, storeSync and the double-base64
// send were moved into RealNode VERBATIM — see real-node.ts. This file is the public shim.
import { Receivers } from "./receivers";
import { fromByteArray, toByteArray } from "base64-js";
import { sha256 as sha256hash } from "@noble/hashes/sha2.js";
import { utf8Bytes as utf8, utf8Decode as fromUtf8 } from "./utf8";
import { SharedDeliveryNode, Tenant, rxMeta, type RxMeta } from "./broker";
import { RealNode } from "./real-node";
import { ServiceNode } from "./service-node";
import { BleMeshBearer, makeFrame } from "./bearer";
import type { MeshRadio } from "./bearer";
import { withUnwrappedSegments } from "./segment-compat";

// Per-stage diagnostic counters (surface in a Sync card). rxOpened/rxOpenFail are the
// app's open() outcome, reported back via onReceive's return value.
export const counters = {
  rxRaw: 0, rxNoPayload: 0, rxSelfEcho: 0, rxSeen: 0,
  rxOpened: 0, rxOpenFail: 0, rxNew: 0, rxDup: 0, txTotal: 0, txAttempt: 0, txFail: 0, peers: -1, mesh: -1,
  // BLE-mesh-specific (ADR 0012), kept separate from the Waku rx/tx above so the card can
  // localize a BLE failure: bleTx = frames we handed to the mesh to flood; bleRx = frames
  // that arrived FROM the mesh at the JS layer. bleRx climbing with no internet == BLE works.
  bleTx: 0, bleRx: 0,
  // Of the bleRx frames, how many the broker actually ROUTED to a tenant (delivered) vs
  // DROPPED as a foreign/unowned topic. bleRx climbing but bleRxDropped climbing == the
  // receiving side never subscribed the topic (the drop is here, not the radio).
  bleRxDelivered: 0, bleRxDropped: 0,
};
export const diag = { chan: 0, msg: 0, err: 0, sample: "", txErr: "" };
export function getRxSample(): string {
  return `chan:${diag.chan} msg:${diag.msg} err:${diag.err}${diag.sample ? " | " + diag.sample : ""}${diag.txErr ? " | txErr:" + diag.txErr : ""}`;
}

// Autoshard (RFC 51 gen-0) for a content topic — must match the C++ core's shardFor.
export function shardFor(contentTopic: string, count = 8): number {
  const parts = contentTopic.split("/"); // ["", app, version, name, enc]
  if (parts.length < 3) return -1;
  const h = sha256hash(utf8(parts[1] + parts[2]));
  let val = 0n;
  for (let i = 24; i < 32; i++) val = (val << 8n) | BigInt(h[i]);
  return Number(val % BigInt(count));
}

// FLEET — logos.test (Logos Test Network, cluster 2, 8 shards). We were on logos.dev,
// but logos.dev migrated to CLUSTER 3: the preset baked into liblogosdelivery still maps
// logos.dev→cluster 2, so a fresh node dials the (now cluster-3) logos.dev boxes with
// cluster-2 config and never meshes — "existing connections persist, new ones fail".
// logos.test stays on cluster 2, which keeps qaku's shard math valid (sha256("qaku"+"1")
// % 8 = shard 0). Preset + entryNodes must stay in lockstep with qaku_core (C++ desktop).
const FLEET_PRESET = "logos.test";

// Kernel operating mode. "Edge" = client-only (filter-subscribe + lightpush-publish, no
// shard relay, no discovery): lighter on battery/data and works on mobile AND WiFi — the
// safe DEFAULT for phones. "Core" = full service node (relays the shard, discovers peers):
// best on stable WiFi/power, historically flaky on cellular. Read only at node start —
// call setNodeMode() BEFORE start(), then relaunch to change it.
export type NodeMode = "Core" | "Edge";
let NODE_MODE: NodeMode = "Edge";
export function setNodeMode(m: NodeMode) { NODE_MODE = m === "Edge" ? "Edge" : "Core"; }
export function getNodeMode(): NodeMode { return NODE_MODE; }

export const ENTRY_NODES: string[] = [
  "/dns4/node-01.do-ams3.logos.test.status.im/tcp/30303/p2p/16Uiu2HAmQ9X2xDfPG3uL77V9piYDhjq14JhKCtcmNYsTMKNqrKCj",
  "/dns4/node-02.do-ams3.logos.test.status.im/tcp/30303/p2p/16Uiu2HAmB8NYprrfQrgWVzsJtYWkfjsXbmJEGNMG6othXsQ53BwG",
  "/dns4/node-01.gc-us-central1-a.logos.test.status.im/tcp/30303/p2p/16Uiu2HAmF8WtwGPmeGHgYAX2277jHgy5cW9F7zsB8EqUjBZQAZQ3",
  "/dns4/node-02.gc-us-central1-a.logos.test.status.im/tcp/30303/p2p/16Uiu2HAmUuXhUW9bdJpzN1kfDziFiUZo4bszTk66cvr7uuyCHXR7",
  "/dns4/node-01.ac-cn-hongkong-c.logos.test.status.im/tcp/30303/p2p/16Uiu2HAmL3oU95jh1BZHozn3uNhx8HEneirgr8M1jEAapzXGDqRF",
  "/dns4/node-02.ac-cn-hongkong-c.logos.test.status.im/tcp/30303/p2p/16Uiu2HAm28CoBZjpyxsanC8tQpbvZ7bZJnVYuB1EgFzb571qpWsV",
];
const SETTLE_MS = 10000;         // KYM SETTLE_MS
const FILTER_RENEW_MS = 60000;   // KYM FILTER_RENEW_MS
const STORE_PAGE = 100;          // KYM STORE_PAGE
const STORE_TIMEOUT_MS = 20000;  // KYM STORE_TIMEOUT_MS
const STORE_MAX_PAGES = 25;      // KYM STORE_MAX_PAGES (25*100 = 2500 events/topic)

// true iff the app opened one. meta (optional, newer transports only): the network timestamp in ns
// (0 = none: BLE, or a shared Loam service too old to pass it), its source and bearer — see RxMeta.
// Duplicates aren't collapsed here: the app dedups by event and should keep the EARLIEST meta.ts.
export type OnReceive = (topic: string, candidates: Uint8Array[], meta?: RxMeta) => boolean;
export type OnStatus = (s: string) => void;

// Edge drops relay + discv5 (it neither serves the shard nor discovers peers); it publishes
// via lightpush and receives via filter, leaning on the fleet's Core nodes. Core is the
// proven RELAY config — no light-client fields (they make waku_new reject → offline).
function buildConfig(): any {
  return NODE_MODE === "Edge"
    ? { mode: "Edge", preset: FLEET_PRESET, entryNodes: ENTRY_NODES, tcpPort: 0 }
    : { mode: "Core", preset: FLEET_PRESET, relay: true, entryNodes: ENTRY_NODES, tcpPort: 0, discv5Discovery: true };
}

// KYM payloadCandidates — verbatim. Passed into RealNode so its listener/store stay pure.
export function payloadCandidates(payload: any): Uint8Array[] {
  const out: Uint8Array[] = [];
  if (Array.isArray(payload)) {
    let s = "";
    for (let i = 0; i < payload.length; i++) s += String.fromCharCode(payload[i] & 0xff);
    let once: Uint8Array | null = null;
    try { once = toByteArray(s); out.push(once); } catch { /* not base64 text */ }
    if (once) { try { out.push(toByteArray(fromUtf8(once))); } catch { /* not double */ } }
    out.push(Uint8Array.from(payload.map((b: number) => b & 0xff)));
  } else if (typeof payload === "string") {
    try {
      const once = toByteArray(payload);
      out.push(once);
      try { out.push(toByteArray(fromUtf8(once))); } catch { /* not double */ }
    } catch { /* not base64 */ }
  }
  // A desktop on delivery >= 0.3.0 (lib v0.39) wraps channel content in a LIP-243 SegmentMessage that
  // our v0.38.1 library passes through: offer the unwrapped payload (and its base64 decodings) too.
  return withUnwrappedSegments(out);
}

// ---- the one node, behind the broker seam ----
// The backend is chosen LAZILY at first use: RealNode (this process runs the node) by
// default, or ServiceNode (bind the device-wide shared service over AIDL) when a client app
// opts in via preferServiceBackend() and the client native module is present. A single-app
// consumer uses start()/join()/publishSealed(); the SERVICE uses registerClient() per tenant.
const receivers = new Receivers();
let preferService = false;
let clientAppId = "app";
let started = false;
export function preferServiceBackend(on: boolean, appId?: string) {
  preferService = on; if (appId) clientAppId = appId;
  // A pre-start diagnostic (e.g. a status widget's refreshPeerInfo) can call ensure() and wire
  // the DEFAULT embedded backend before we know this preference — and ensure() is idempotent,
  // so the shared node would never be used. If start() hasn't run yet, re-wire to match.
  if (shared && !started) {
    const wantService = on && ServiceNode.available();
    if ((backend instanceof ServiceNode) !== wantService) {
      wire(wantService ? new ServiceNode({ appId: clientAppId, counters, diag }) : makeReal());
    }
  }
}

let backend: RealNode | ServiceNode | null = null;
let shared: SharedDeliveryNode | null = null;
let tenant: Tenant | null = null;
function makeReal(): RealNode {
  return new RealNode({ counters, diag, payloadCandidates, entryNodes: ENTRY_NODES, buildConfig,
    SETTLE_MS, FILTER_RENEW_MS, STORE_PAGE, STORE_TIMEOUT_MS, STORE_MAX_PAGES });
}
function wire(b: RealNode | ServiceNode) {
  backend = b;
  shared = new SharedDeliveryNode(backend);
  // the app's single tenant opens (decrypts) via onReceive and reports back.
  tenant = shared.registerTenant("app").onMessage(
    (topic: string, cands: Uint8Array[], meta: RxMeta) => receivers.dispatch(topic, cands, meta),
  );
}
function ensure() {
  if (shared) return;
  wire((preferService && ServiceNode.available()) ? new ServiceNode({ appId: clientAppId, counters, diag }) : makeReal());
}

// Refresh live node health (peers/mesh) — on the ServiceNode path this pulls the
// shared node's metrics over AIDL. Call from a debug/status poll; no-op on RealNode
// (its counters update on receive). Lets a Debug panel show real peers/mesh instead of -1.
export function refreshDebug(): Promise<void> {
  const b = backend as any;
  return b && typeof b.refreshPeerInfo === "function" ? b.refreshPeerInfo() : Promise.resolve();
}

// Feature flags apps gate on (mirrors loam_core capabilities()). networkTs: onReceive's meta.ts is
// the network message timestamp when the backend has one — on the shared Loam service only if that
// service is new enough (ServiceNode.metaSupported(); otherwise meta.ts is 0).
export function capabilities(): { networkTs: boolean; serviceMeta: boolean | null } {
  const b = backend as any;
  return { networkTs: true, serviceMeta: b instanceof ServiceNode ? b.metaSupported() : null };
}
export { type RxMeta } from "./broker";

export function usingServiceBackend(): boolean { return backend instanceof ServiceNode; }
export function serviceNodeDown(): boolean { return backend instanceof ServiceNode ? backend.isNodeDown() : false; }
export function serviceAwaitingApproval(): boolean { return backend instanceof ServiceNode ? backend.isAwaitingApproval() : false; }
export function launchSharedService(): void { if (backend instanceof ServiceNode) backend.launchService(); }
// The silent peer-drop: the shared node is bound, running and approved, but reports ZERO fleet
// peers — so nothing syncs, yet serviceNodeDown()/serviceAwaitingApproval() are both false and the
// old banner stayed quiet. counters.peers is -1 until the node reports metrics (then the real count,
// 0 if none), so key on an explicit 0. Callers should refreshDebug() first so peers is current.
export function serviceNoPeers(): boolean {
  return backend instanceof ServiceNode
    && !backend.isNodeDown()
    && !backend.isAwaitingApproval()
    && counters.peers === 0
    && !(backend.blePeers > 0);   // Bluetooth-only is connected: Loam's mesh carries the sync
}
// Explicit "why isn't the shared node being used" diagnostic — surfaced in-app for debugging.
let lastServiceError = "";
// ---- identities held by Loam (loam-keycard ADR 0001) ----
// One root in the Loam app → a separate identity per space (calendar, room, book…) plus one shared
// "main" identity (contextId ""). Loam scopes every request to THIS app, so apps can't reach each
// other's identities. Each returns {error} when there is no shared Loam node (the app runs its own
// node or Loam is older) — callers then keep using their own local key.
export type LoamIdentity = { address: string; pubHex: string; path: string };
async function hd(req: object): Promise<any> {
  ensure();
  if (!(backend instanceof ServiceNode)) return { error: "no shared Loam node" };
  return backend.hdCall(req);
}
/** {exists, mainAddress?, mainPubHex?} — whether the user has set up an identity in Loam. */
export function loamIdentityStatus(): Promise<{ exists?: boolean; mainAddress?: string; mainPubHex?: string; error?: string }> {
  return hd({ op: "status" });
}
/** The identity for a space (contextId), or the main identity for "". */
export function loamIdentity(contextId: string): Promise<LoamIdentity | { error: string }> {
  return hd({ op: "identity", contextId });
}
/** Sign a 32-byte hex digest → {sig: 64-byte r||s hex (low-S), pub, address}. */
export function loamSign(contextId: string, digestHex: string): Promise<{ sig: string; pub: string; address: string } | { error: string }> {
  return hd({ op: "sign", contextId, digestHex });
}

export async function serviceDiag(): Promise<string> {
  const avail = ServiceNode.available();
  const usingSvc = backend instanceof ServiceNode;
  const nodeDiag = usingSvc ? await (backend as ServiceNode).diag() : "backend is embedded (RealNode)";
  return `prefer=${preferService} available=${avail} using=${usingSvc} | ${nodeDiag}${lastServiceError ? " | " + lastServiceError : ""}`;
}

export function deliveryAvailable(): boolean { return RealNode.available() || ServiceNode.available(); }
export function getStoreInfo(): string { return backend ? backend.storeInfo : ""; }
/** The phone's RLN quota as Loam reports it (shared node only; null on an older Loam or an own node). */
export function loamRln(): any { return backend && (backend as any).rln ? (backend as any).rln : null; }
/** For diagnostics (the Loam app's status dump): the node's joined and pending topics; null on a service client. */
export function nodeTopicState(): { joined: string[]; pending: string[] } | null {
  return backend instanceof RealNode ? backend.topicState() : null;
}
export function getCtx(): string { return backend ? backend.getCtx() : ""; }

// ---- multi-tenant API for the shared-delivery SERVICE ----
// A single-app consumer (qaku/kym) uses start()/join()/publishSealed() unchanged (the
// implicit "app" tenant above). The SERVICE, which owns the device-wide node, registers
// ONE tenant per bound client app instead: each client subscribes via its Tenant, sends
// via publishSealed(topic,bytes) (send is node-level), and receives via its onMessage,
// routed by content topic. Bring the node up first with start({topics:[], …}).
// `opts.cacheLimit > 0` opts this client into offline caching (ADR 0011): when it
// unbinds, the service keeps its subscription and buffers messages instead of
// dropping them. The consent decision (per approved app) lives in the service and
// is passed here. Re-registering an already-known (detached) client REATTACHES —
// it drains the buffer through `onMessage` in order and returns the replay report
// (`dropped > 0` means the cache overflowed, so the client should still reconcile).
export function registerClient(
  appId: string,
  onMessage: (topic: string, candidates: Uint8Array[], meta?: RxMeta) => boolean,
  opts?: { cacheLimit?: number },
): Tenant {
  ensure();
  const existed = shared!.tenants.has(appId);
  const tenant = shared!.registerTenant(appId, opts);
  // Re-bind of a cached, detached client → drain what arrived while it was away
  // (report is on tenant.lastReplay: dropped > 0 means the client should reconcile).
  if (existed && tenant.cacheLimit > 0) tenant.reattach(onMessage as any);
  else tenant.onMessage(onMessage);
  return tenant;
}
// Toggle a client's offline caching live (the shared-delivery consent UI calls this).
// 0 disables; a positive limit enables. Any already-buffered messages still drain.
export function setClientCache(appId: string, cacheLimit: number): void {
  ensure(); const t = shared!.tenants.get(appId); if (t) t.cacheLimit = cacheLimit;
}
// Read a client's cache state for display: its limit + how many are buffered now.
export function clientCacheInfo(appId: string): { cacheLimit: number; buffered: number } {
  ensure(); const t = shared!.tenants.get(appId);
  return t ? { cacheLimit: t.cacheLimit, buffered: t.buffered() } : { cacheLimit: 0, buffered: 0 };
}
// Cold-start history pull for one tenant (the shared-node side of storeSync) — run the node's store
// query and route each stored message back to this tenant through the normal receive path.
export function clientStoreSync(appId: string): Promise<{ msgs: number; events: number; detail: string }> {
  ensure(); return shared!.clientStoreSync(appId);
}
export function clientSubscribe(appId: string, topic: string): Promise<void> {
  ensure(); const t = shared!.tenants.get(appId); return t ? t.subscribe(topic) : Promise.resolve();
}
export function clientUnsubscribe(appId: string, topic: string): Promise<void> {
  ensure(); const t = shared!.tenants.get(appId); return t ? t.unsubscribe(topic) : Promise.resolve();
}
// An approved app that is NOT connected right now (Loam just started, or the app is closed): create its
// tenant DETACHED (no live callback) with caching on, and join the topics it used before, so messages for
// it are received and buffered until it connects (registerClient then reattaches and drains them).
// A tenant that already exists keeps its callback; only missing topics are joined.
export async function restoreClient(appId: string, topics: string[], cacheLimit: number): Promise<Tenant> {
  ensure();
  const t = shared!.registerTenant(appId, { cacheLimit });
  for (const topic of topics) if (!t.topics.has(topic)) { try { await t.subscribe(topic); } catch { /* retried on the next subscribe */ } }
  return t;
}
/** Is this client's tenant connected (live callback) right now? */
export function clientAttached(appId: string): boolean {
  ensure(); return !!shared!.tenants.get(appId)?.cb;
}
// Client unbound. A caching client DETACHES (keep the subscription + buffer, unless
// `hard`); a non-caching one (or hard opt-out) CLOSES (unsubscribe + drop).
export function unregisterClient(appId: string, opts?: { hard?: boolean }): Promise<void> {
  ensure();
  const t = shared!.tenants.get(appId);
  if (!t) return Promise.resolve();
  if (t.cacheLimit > 0 && !(opts && opts.hard)) { t.detach(); return Promise.resolve(); }
  return t.close();
}

// Bring the node up (or, if up, join new topics), then record topic ownership so the
// broker routes those topics to this app's tenant.
let deviceId = "";   // remembered so the telemetry feature can stamp snapshots without app plumbing
// senderSecret: a random per-install secret that keys the per-topic SDS sender ids (ADR 0022). Pass
// one; without it the deviceId keys them.
export async function start(opts: { deviceId: string; senderSecret?: string; topics: string[]; onReceive: OnReceive; onStatus?: OnStatus }): Promise<void> {
  receivers.add(opts.onReceive);
  // A second engine in the same app (see ./receivers.ts): the node is up or coming up, so only add its topics.
  if (starting) { try { await starting; } catch { /* the first start's error is its caller's */ } }
  if (running) { await join(opts.topics); return; }
  starting = startOnce(opts);
  try { await starting; } finally { starting = null; }
}
let starting: Promise<void> | null = null;
let running = false;   // up and not stopped: a later start() only joins; after stop() it starts again
async function startOnce(opts: { deviceId: string; senderSecret?: string; topics: string[]; onStatus?: OnStatus }): Promise<void> {
  deviceId = opts.deviceId;
  ensure();
  backend!.setDeviceId(opts.deviceId, opts.senderSecret);
  try {
    await backend!.start(opts.topics, opts.onStatus);
  } catch (e) {
    // Shared service selected but not bindable (Logos Delivery not installed) → fall back
    // to an embedded node so the app still works standalone.
    if (backend instanceof ServiceNode) {
      lastServiceError = "start fell back: " + String((e as any)?.message || e);
      try { opts.onStatus && opts.onStatus("Shared node unavailable — using own node"); } catch { /* */ }
      wire(makeReal());
      backend!.setDeviceId(opts.deviceId, opts.senderSecret);
      await backend!.start(opts.topics, opts.onStatus);
    } else { throw e; }
  }
  shared!._adopt("app", opts.topics);   // the single tenant owns the initial topics (no reliance on join())
  started = true; running = true;        // lock the backend choice; preferServiceBackend re-wires only pre-start
}

// ---- telemetry (offline-buffered node diagnostics) — a transport FEATURE, see ./telemetry.ts ----
// enableTelemetry(secret) and the node buffers its own stats offline + flushes them to a sealed topic
// when the fleet returns; any UI reads telemetryStatus(). Lazy-loaded so the pure core never pulls in
// expo-*/@noble — call it after start() so the deviceId is known.
let _tele: typeof import("./telemetry") | null = null;
// Idempotent + reconfigurable: call with a new secret to restart telemetry on it; call with "" to turn
// it off. Lets a UI toggle/secret-field drive it at runtime (not just the build-time env default).
export async function enableTelemetry(secret: string, opts?: { everyMs?: number }): Promise<void> {
  if (!_tele) _tele = await import("./telemetry");
  _tele.stop();
  if (secret) _tele.start(secret, { deviceId, everyMs: opts?.everyMs });
}
export function disableTelemetry(): void { try { _tele?.stop(); } catch { /* */ } }
export function flushTelemetry(): Promise<number> { try { return _tele?.flush() ?? Promise.resolve(0); } catch { return Promise.resolve(0); } }
export function telemetryStatus(): { enabled: boolean; topic?: string; buffered?: number; lastFlush?: string; lastError?: string } {
  try { return _tele?.status() ?? { enabled: false }; } catch { return { enabled: false }; }
}

// Publish a sealed payload on a topic (RealNode double-base64s over SDS; ServiceNode forwards to the service).
// When the BLE mesh bearer is armed, ALSO flood the same sealed bytes to nearby peers — the
// event log doesn't care which bearer carried a write, and dedup is by event id.
export async function publishSealed(topic: string, sealed: Uint8Array): Promise<void> {
  ensure();
  // The two bearers are INDEPENDENT (that's the point of MultiBearer). Flood the mesh
  // FIRST and swallow its errors, so a Waku failure can't skip it — otherwise a fully
  // offline phone (backend.send throws: node not settled, or lightpush has no peers)
  // never floods its own writes onto BLE, and only online→offline propagates. The Waku
  // send stays AFTER and still throws on failure, so the caller's requeue-for-Waku logic
  // (retry when back online → the event still reaches the fleet/store) is preserved.
  // meshOk only when a nearby peer actually got it: an armed mesh with nobody in range sends
  // nothing, and treating that as delivered swallowed the Waku error below, so the app never
  // re-queued a write that went nowhere.
  let meshOk = false;
  if (mesh) {
    counters.bleTx++; noteTopic(meshTxTopics, topic);
    try { await mesh.send(makeFrame(topic, sealed)); meshOk = mesh.reachablePeers() > 0; } catch { /* mesh is best-effort */ }
  }
  try {
    await backend!.send(topic, sealed);
  } catch (e) {
    // The Waku send throws when the node isn't fleet-settled ("node-null"), so an online caller
    // re-queues for retry. But over a BLE-only start the mesh ALREADY carried the frame to nearby
    // peers — so swallowing the throw here (only when meshOk) stops the app from queuing a write
    // that DID propagate. Online (no mesh armed) the throw still bubbles up → retry-for-fleet.
    if (!meshOk) throw e;
  }
}

// Fire-and-forget RAW publish — NO SDS reliable channel. For diagnostics/telemetry: a cold-joining
// collector can never resolve SDS causal deps (channel sends pile up "missing dependencies" and never
// deliver), and reliability/ordering are waste here anyway. Uses the backend's raw relay when it has one
// (RealNode.sendRaw). Fleet only: diagnostics never ride the BLE mesh, where nearby phones would
// relay them and count them as dropped (they own no telemetry topic). Best-effort; never throws.
export async function publishRaw(topic: string, sealed: Uint8Array): Promise<void> {
  ensure();
  const b = backend as any;
  try {
    if (b && typeof b.sendRaw === "function") await b.sendRaw(topic, sealed);
    else await backend!.send(topic, sealed);   // no raw path (e.g. ServiceNode) → fall back to the normal send
  } catch { /* fire-and-forget */ }
}

// ---- BLE mesh bearer (ADR 0012) — TRANSPARENT, auto-armed on degrade ----
// A second bearer beside Waku, and deliberately NOT an app feature. The node (this transport;
// ultimately the shared delivery service, ADR 0010) owns the mesh. The app/service registers
// the native radio ONCE via setMeshRadio(); the transport then AUTO-ARMS the mesh when the
// internet path degrades (Waku peers hit 0 / isolated) and duty-cycles it DOWN when the fleet
// is healthy again — apps just call publishSealed()/receive and never toggle anything. A
// "conference" force keeps it on regardless. Received frames funnel into the SAME broker route
// as Waku (the tenant opens the sealed bytes; sync dedups by event id), and sends fan to
// whichever bearers are up — so BLE is invisible below the sync layer, by design.
let mesh: BleMeshBearer | null = null;
// ── mesh routing diagnostics ─────────────────────────────────────────────────
// The BLE-vs-Waku "not treated equally" bug is a topic-match question: a frame only
// delivers if its topic is in the broker's owners map. Record the last few topics we
// FLOOD (tx), and the last few we DELIVER vs DROP on receive, plus the owned set — so a
// glance shows whether the sender's topic matches what the receiver subscribed. Tails only
// (topics are long); newest-first, deduped, capped.
const meshTxTopics: string[] = [];
const meshRxDeliv: string[] = [];
const meshRxDrop: string[] = [];
function topicTail(t: string): string { return t && t.length > 14 ? "…" + t.slice(-14) : t || "(empty)"; }
function noteTopic(ring: string[], t: string): void {
  const tail = topicTail(t);
  const i = ring.indexOf(tail); if (i >= 0) ring.splice(i, 1);
  ring.unshift(tail); while (ring.length > 4) ring.pop();
}
// Snapshot for a Debug panel: what we flood, what we own, what we deliver/drop over BLE.
export function meshRouteDiag(): { tx: string[]; owned: string[]; deliv: string[]; drop: string[] } {
  return {
    tx: [...meshTxTopics],
    owned: (shared ? shared.ownedTopics() : []).map(topicTail),
    deliv: [...meshRxDeliv],
    drop: [...meshRxDrop],
  };
}
let meshRadioFactory: (() => MeshRadio) | null = null;
let meshForced = false;
let meshOpts: { ttl?: number } | undefined;
let meshTimer: ReturnType<typeof setInterval> | null = null;

// Register (or clear) the device's mesh radio capability. Called ONCE at node bring-up by the
// app or the shared-delivery service — not per publish, not per app toggle.
export function setMeshRadio(factory: (() => MeshRadio) | null, opts?: { ttl?: number }): void {
  meshRadioFactory = factory; meshOpts = opts;
  if (factory) {
    if (!meshTimer) meshTimer = setInterval(() => { void evaluateMesh(); }, 15000);
    void evaluateMesh();
  } else {
    if (meshTimer) { clearInterval(meshTimer); meshTimer = null; }
    void disarmMesh();
  }
}
// Conference / "offline mesh" override — the ONE user-facing control (ADR 0012): force the
// mesh on regardless of fleet health. Off = transparent auto-arm-on-degrade.
export function forceMesh(on: boolean): void { meshForced = on; void evaluateMesh(); }
export function meshForcedOn(): boolean { return meshForced; }
export function meshEnabled(): boolean { return mesh !== null; }
export function meshPeers(): number { return mesh ? mesh.reachablePeers() : 0; }

// The auto-arm decision. "Internet path degraded" = not confirmed-connected to the fleet;
// counters.peers is the Waku peer count (refreshed here). NB: peer counts under-report on
// Edge (a 0 is "unknown", never trusted as truth elsewhere) — so this errs toward arming the
// fallback, which is the safe direction; the force override is the reliable path. The real
// trigger will also watch publish failures — TODO once we have on-device signal.
async function evaluateMesh(): Promise<void> {
  if (!meshRadioFactory) return;
  try { if (backend && typeof backend.refreshPeerInfo === "function") await backend.refreshPeerInfo(); } catch { /* */ }
  const degraded = meshForced || counters.peers <= 0;
  if (degraded && !mesh) await armMesh();
  else if (!degraded && mesh && !meshForced) await disarmMesh();
}
// A tick or a forceMesh() landing while `m.start()` is still awaiting would otherwise build a
// second bearer + radio that nothing ever stops, delivering every frame twice.
let arming: Promise<void> | null = null;
// Bumped by every disarm: an arm whose radio start resolves AFTER a disarm must stop it, not install it
// (else the radio runs forever with nothing that will ever stop it).
let meshEpoch = 0;
async function armMesh(): Promise<void> {
  if (mesh || !meshRadioFactory) return;
  if (arming) return arming;
  arming = armMeshNow().finally(() => { arming = null; });
  return arming;
}
async function armMeshNow(): Promise<void> {
  ensure();
  const epoch = meshEpoch;
  const factory = meshRadioFactory;
  if (!factory) return;   // radio removed while this arm was queued
  const m = new BleMeshBearer(factory(), meshOpts);
  m.onReceive((f) => {
    counters.rxRaw++; counters.bleRx++;
    const opened = shared ? shared._route(f.topic, [f.payload], rxMeta(0, "", "ble")) : false;   // BLE: no network ts
    if (opened) { counters.rxNew++; counters.bleRxDelivered++; noteTopic(meshRxDeliv, f.topic); }
    else { counters.rxDup++; counters.bleRxDropped++; noteTopic(meshRxDrop, f.topic); }
  });
  try {
    await m.start();
    if (epoch !== meshEpoch) { try { await m.stop(); } catch { /* */ } return; }   // disarmed meanwhile
    mesh = m;
  } catch { try { await m.stop(); } catch { /* */ } /* radio not ready — retry next tick */ }
}
async function disarmMesh(): Promise<void> { meshEpoch++; const m = mesh; mesh = null; if (m) { try { await m.stop(); } catch { /* */ } } }

// Add topics after the node is up — via the tenant so the broker records ownership and
// subscribes the underlying node exactly once per topic (refcounted).
export async function join(topics: string[]): Promise<void> {
  ensure();
  // ALWAYS route through the tenant/broker — never drop a join because the node isn't ready yet.
  // broker._subscribe records tenant OWNERSHIP synchronously (so an incoming frame on this topic
  // is never "unowned"), and the underlying node.subscribe records the topic even before ready and
  // re-subscribes it on `logosDeliveryConnected` (dbcf031). The old `if (!isReady() && !mesh)
  // return` early-exit dropped a room joined during the shared-node bind window ENTIRELY — no
  // record, no retry — so the app silently never received on it. That defeated dbcf031.
  for (const t of topics) if (!tenant!.topics.has(t)) await tenant!.subscribe(t);
}

// Stop receiving topics this app joined (e.g. a removed repo). On the shared node, Loam stops receiving and
// caching them for the app (an older Loam ignores it).
export async function leave(topics: string[]): Promise<void> {
  ensure();
  for (const t of topics) if (tenant!.topics.has(t)) { try { await tenant!.unsubscribe(t); } catch { /* */ } }
}

export async function stop(): Promise<void> { running = false; if (backend) await backend.stop(); }

export function storeSync(onCandidates: (topic: string, candidates: Uint8Array[], meta?: RxMeta) => boolean) {
  ensure(); return backend!.storeSync(onCandidates);
}

export function refreshPeerInfo(): Promise<void> { ensure(); return backend!.refreshPeerInfo(); }

// Per-topic plain relay instead of SDS channels (relay-topics.ts): Scala by default.
export { setTopicMode, isRelayTopic } from "./relay-topics";
