// ServiceNode — the CLIENT-side UnderlyingNode. Instead of running its own liblogosdelivery
// node (RealNode), it binds the device-wide Logos Delivery SERVICE over AIDL and routes
// subscribe/send/receive through it. Drop-in for RealNode: same surface the transport uses.
//
// Requires the host app to provide a `LogosDeliveryClient` native module (binds the AIDL
// service, forwards calls, emits received messages). If that module is absent (service not
// integrated), ServiceNode.available() is false and the transport falls back to RealNode.
import { rxMeta, type RxMeta } from "./broker";
import { NativeModules, NativeEventEmitter } from "react-native";
import { fromByteArray, toByteArray } from "base64-js";
import type { UnderlyingNode } from "./broker";
import { withUnwrappedSegments } from "./segment-compat";

const Client = (NativeModules as any).LogosDeliveryClient;
const emitter = Client ? new NativeEventEmitter(Client) : null;

export class ServiceNode implements UnderlyingNode {
  private appId: string;
  private counters: any;
  // Shared tx diagnostics object. NOT named `diag`: that is the diag() METHOD below, and an instance
  // field of the same name shadowed it, so serviceDiag() threw "diag is not a function".
  private txDiag: any;
  private ready = false;
  private route: (topic: string, payload: any, meta?: RxMeta) => boolean = () => false;
  rln: any = null;          // last RLN summary from Loam's metrics (used/limit/proofs/medianMs/endsInSec)
  private features = 0;   // what the Loam service agreed to (setClientFeatures): 1 = network-timestamp meta
  private listenerAttached = false;
  private reconnectTimer: any = null;
  nodeDown = false;   // bound, but the service app's node/JS isn't running (no metrics)
  awaitingApproval = false;   // bound + node up, but this app hasn't been approved by the owner
  private sawNodeUp = false;  // have we seen the shared node actually report health this session?
  readonly joinedTopics = new Set<string>();
  // BLE mesh state proxied from the shared Loam node's metrics (see refreshPeerInfo).
  blePeers = 0; bleArmed = false; bleForced = false;
  storeInfo = "store: via shared service";

  constructor(opts: { appId: string; counters?: any; diag?: any }) { this.appId = opts.appId; this.counters = opts.counters; this.txDiag = opts.diag; }

  static available(): boolean { return !!Client; }
  setDeviceId(_id: string, _senderSecret?: string) { /* the shared service owns node identity */ }
  isReady(): boolean { return this.ready; }
  getCtx(): string { return this.ready ? "service" : ""; }

  /** True once the bound Loam service delivers network timestamps (meta.ts); false = an older Loam. */
  metaSupported(): boolean { return (this.features & 1) !== 0; }

  onReceive(route: (topic: string, payload: any, meta?: RxMeta) => boolean): void {
    this.route = route;
    if (this.listenerAttached || !emitter) return;
    this.listenerAttached = true;
    // The service forwards each message as a JSON array of base64 payload candidates
    // (it stays a blind pipe; we open with our own key upstream, exactly like RealNode).
    emitter.addListener("logosDeliveryMessage", (m: { topic?: string; candidatesJson?: string; metaJson?: string }) => {
      try {
        if (!this.ready) return;
        const topic = m.topic || "";
        if (this.counters) this.counters.rxRaw = (this.counters.rxRaw || 0) + 1;
        const arr: string[] = m.candidatesJson ? JSON.parse(m.candidatesJson) : [];
        // withUnwrappedSegments: the service may predate segment-compat, so unwrap here too.
        const cands = withUnwrappedSegments(arr.map((b64) => toByteArray(b64)));
        // metaJson only comes from a Loam that agreed to send it; an older one gives no meta (ts 0).
        let meta: RxMeta | undefined;
        if (m.metaJson) { try { const j = JSON.parse(m.metaJson); meta = rxMeta(j.ts, j.source, j.bearer || "delivery"); } catch { /* */ } }
        this.route(topic, cands, meta);
      } catch { /* never throw in the listener */ }
    });
    // Reconnect lifecycle: when the service is updated/killed and comes back, re-subscribe
    // our topics (the owner's grant persists, so no re-prompt). While it's gone, keep rebinding.
    emitter.addListener("logosDeliveryConnected", () => {
      for (const t of this.joinedTopics) { try { Client.subscribe(t); } catch { /* */ } }
      // a restarted/updated Loam re-decides what it serves (native re-ran setClientFeatures)
      try { if (typeof Client.features === "function") Promise.resolve(Client.features()).then((f: any) => { this.features = Number(f) || 0; }, () => {}); } catch { /* */ }
      this.ready = true; this.nodeDown = false;
      if (this.reconnectTimer) { clearInterval(this.reconnectTimer); this.reconnectTimer = null; }
    });
    emitter.addListener("logosDeliveryDisconnected", () => {
      // The service went away -> the shared node is DOWN. Show "Loam isn't running" (not a stale
      // "not approved"), and forget we ever saw it up so a fresh bind re-evaluates from scratch.
      this.ready = false; this.nodeDown = true; this.awaitingApproval = false; this.sawNodeUp = false;
      if (!this.reconnectTimer) this.reconnectTimer = setInterval(() => { try { Client.reconnect(); } catch { /* */ } }, 3000);
    });
  }

  // The service app is installed but its node/JS isn't running (bound, but no metrics).
  isNodeDown(): boolean { return this.nodeDown; }
  // Bring the Logos Delivery app to the foreground so its node starts (call from foreground).
  launchService(): void { try { Client.launchService && Client.launchService(); } catch { /* */ } }
  async diag(): Promise<string> { try { return Client && Client.diag ? await Client.diag() : "client module has no diag()"; } catch (e: any) { return "diag() threw: " + (e?.message || e); } }
  async serviceInstalled(): Promise<boolean> { try { return await Client.isInstalled(); } catch { return false; } }

  async start(initialTopics: string[], onStatus?: (s: string) => void): Promise<void> {
    if (!Client) throw new Error("LogosDeliveryClient native module not present");
    const step = (s: string) => { try { onStatus && onStatus(s); } catch { /* */ } };
    step("Binding shared node…");
    const ok = await Client.connect();          // bind the AIDL service
    if (!ok) throw new Error("could not bind Logos Delivery service");
    await Client.register(this.appId);          // triggers the "Allow App X?" consent
    try { this.features = typeof Client.features === "function" ? Number(await Client.features()) || 0 : 0; } catch { this.features = 0; }
    step("Awaiting approval / syncing…");
    for (const t of initialTopics) { await Client.subscribe(t); this.joinedTopics.add(t); }
    this.ready = true;
    step("Connected (shared node)");
  }

  async subscribe(topic: string): Promise<void> {
    if (this.joinedTopics.has(topic)) return;
    // Record the topic even BEFORE the shared node is ready, so the `logosDeliveryConnected`
    // handler re-subscribes it on connect. The old `if (!this.ready) return` dropped an early
    // subscribe AND never recorded it → an app that joined a room before its shared-node binding
    // settled never registered that topic in the broker → its frames were silently dropped as
    // "unowned" (the qaku-over-BLE "delivered:0" bug). Mirrors the RealNode.subscribe fix.
    this.joinedTopics.add(topic);
    if (this.ready) await Client.subscribe(topic);
  }
  async unsubscribe(topic: string): Promise<void> {
    if (!this.joinedTopics.delete(topic)) return;
    // Loam >= 0.0.66 stops receiving + caching it for us; an older Loam has no such call (ignored).
    try { if (typeof Client.unsubscribe === "function") await Client.unsubscribe(topic); } catch { /* */ }
  }

  /**
   * Ask Loam what it holds for THIS app, and repair it: register again when Loam doesn't know us (its JS
   * restarted, or it missed our register), subscribe again any topic it lacks. Returns Loam's answer, or
   * null for an older Loam without the call. {authorized, registered, js, node, peers, topics, missing}.
   */
  async checkWithLoam(): Promise<any | null> {
    if (!Client || typeof Client.clientState !== "function") return null;
    let st: any;
    try { const raw = await Client.clientState(JSON.stringify([...this.joinedTopics])); if (!raw) return null; st = JSON.parse(raw); }
    catch { return null; }
    if (st.authorized && !st.registered) {
      try { await Client.register(this.appId); } catch { /* */ }
      for (const t of this.joinedTopics) { try { await Client.subscribe(t); } catch { /* */ } }
      st.repaired = "registered again";
    } else if (st.authorized && Array.isArray(st.missing) && st.missing.length) {
      for (const t of st.missing) if (this.joinedTopics.has(t)) { try { await Client.subscribe(t); } catch { /* */ } }
      st.repaired = `subscribed ${st.missing.length} topic(s) again`;
    }
    return st;
  }

  async send(topic: string, sealed: Uint8Array): Promise<void> {
    if (!this.ready) { if (this.txDiag) this.txDiag.txErr = "node-null"; throw new Error("node-null"); }
    if (this.counters) this.counters.txAttempt = (this.counters.txAttempt || 0) + 1;
    try {
      await Client.send(topic, fromByteArray(sealed));
      if (this.counters) this.counters.txTotal = (this.counters.txTotal || 0) + 1;
      if (this.txDiag) this.txDiag.txErr = "";
    } catch (e: any) {
      if (this.counters) this.counters.txFail = (this.counters.txFail || 0) + 1;
      if (this.txDiag) this.txDiag.txErr = String((e && (e.message || e.code)) || e).slice(0, 140);
      throw e;
    }
  }

  // Store history + live peer metrics belong to the service's node; not proxied yet.
  async storeSync(_onCandidates: (t: string, c: Uint8Array[]) => boolean): Promise<{ msgs: number; events: number; detail: string }> {
    // On the shared node the store pull runs in the Loam service (which owns the node with the store
    // query). We just TRIGGER it over AIDL; the pulled messages come back through the normal receive
    // callback (the service dispatches them to us like live messages), which the app already folds —
    // so _onCandidates isn't used on this path. Requires a Loam service that handles requestStoreSync.
    if (!Client || typeof Client.requestStoreSync !== "function") {
      this.storeInfo = "store: shared node has no store proxy (update Loam)";
      return { msgs: 0, events: 0, detail: this.storeInfo };
    }
    // Loam >= 0.0.66: check (and repair) what Loam holds for us first, then ask for a pull that says
    // whether it was taken. Nothing fails silently: the detail names why a pull couldn't run.
    const st = await this.checkWithLoam();
    if (st && typeof Client.requestStoreSyncChecked === "function") {
      if (!st.authorized) { this.storeInfo = "store: this app isn't approved in Loam"; return { msgs: 0, events: 0, detail: this.storeInfo }; }
      let ans: any = null;
      try { const raw = await Client.requestStoreSyncChecked(); ans = raw ? JSON.parse(raw) : null; } catch { ans = null; }
      const fix = st.repaired ? `; ${st.repaired}` : "";
      if (ans && ans.accepted) this.storeInfo = `store: Loam accepted (${ans.topics ?? "?"} topics${ans.queued ? ", Loam starting" : ""}${st.node === false ? ", node not connected yet" : ""})${fix}`;
      else this.storeInfo = `store: Loam refused (${ans?.reason ?? "no answer"})${fix}`;
      return { msgs: 0, events: 0, detail: this.storeInfo };
    }
    try { Client.requestStoreSync(); } catch { /* */ }
    this.storeInfo = "store: requested via shared node (history arrives on receive)";
    return { msgs: 0, events: 0, detail: this.storeInfo };
  }
  // Pull the shared node's live peers/mesh over AIDL so the app's status + the
  // optimistic publish-confirmation (which key off counters.mesh) work as on an
  // embedded node. The service stays a blind pipe — this is only node health.
  async refreshPeerInfo(): Promise<void> {
    if (!this.ready || !this.counters || typeof Client.metrics !== "function") return;
    const wasUp = this.sawNodeUp && !this.nodeDown; // was the shared node reporting health before this poll?
    try {
      const m = JSON.parse(await Client.metrics());
      if (m.authorized === false) {
        // authorized:false is AMBIGUOUS. A genuinely-unapproved caller on a RUNNING node gets it,
        // but so does a Loam that's bound yet whose node/JS hasn't primed the approved-apps list
        // (a headless bind before the UI's preloadGrants ran also returns authorized:false). If we
        // have NEVER seen this node actually report health this session, it's the latter -> show
        // "Loam isn't running", not an approval problem. Only once we've seen the node up do we
        // trust authorized:false as a real approval gate.
        if (!this.sawNodeUp) { this.nodeDown = true; this.awaitingApproval = false;
          this.counters.peers = -1; this.counters.mesh = -1; this.blePeers = 0; return; }
        this.awaitingApproval = true; this.nodeDown = false;
        this.counters.peers = -1; this.counters.mesh = -1; this.blePeers = 0; return;
      }
      this.awaitingApproval = false;
      this.nodeDown = typeof m.peers !== "number";   // bound but node/JS not reporting
      if (typeof m.peers === "number") { this.counters.peers = m.peers; this.sawNodeUp = true; }
      if (typeof m.mesh === "number") this.counters.mesh = m.mesh;
      // Loam 0.0.78+: the phone's RLN quota (shared by every app) — shown in LoamDebug.
      if (m.rln && typeof m.rln === "object") this.rln = m.rln;
      // Proxy the shared node's BLE bearer (Loam >= 0.0.41 sends `ble`). A client runs no mesh of its
      // own, so without this it saw peers 0 over Bluetooth-only and showed "Not connected to Loam"
      // while Bluetooth was carrying its sync. A nearby BLE peer counts as reachability.
      const ble = m.ble;
      if (ble && typeof ble === "object") {
        this.blePeers = ble.peers || 0; this.bleArmed = !!ble.armed; this.bleForced = !!ble.forced;
        this.counters.bleTx = ble.tx || 0; this.counters.bleRx = ble.rx || 0;
        this.counters.bleRxDelivered = ble.delivered || 0; this.counters.bleRxDropped = ble.dropped || 0;
        if (this.blePeers > 0 && (this.counters.mesh || 0) <= 0) this.counters.mesh = this.blePeers;
      } else { this.blePeers = 0; }
      // Loam's NODE just came up (e.g. Loam started AFTER Scala bound the AIDL service). The service
      // stayed bound the whole time, so `logosDeliveryConnected` never fired and our topic subscribes —
      // sent while the node was down — never reached a running node. Re-apply them now, or the app is
      // "connected" but the node relays nothing → no sync. Mirrors the reconnect handler.
      if (!this.nodeDown && !wasUp) {
        for (const t of this.joinedTopics) { try { await Client.subscribe(t); } catch { /* */ } }
      }
    } catch { this.nodeDown = true; this.blePeers = 0; }
  }
  // HD identity request to Loam (loam-keycard ADR 0001): Loam derives/signs in THIS app's namespace.
  async hdCall(req: object, timeoutMs = 20000): Promise<any> {
    if (!Client || typeof Client.hdCall !== "function") return { error: "update this app's Loam client" };
    const answer: Promise<string> = Client.hdCall(JSON.stringify(req));
    const timeout = new Promise<string>((res) => setTimeout(() => res('{"error":"Loam did not answer"}'), timeoutMs));
    try { return JSON.parse(await Promise.race([answer, timeout])); } catch { return { error: "bad answer from Loam" }; }
  }
  isAwaitingApproval(): boolean { return this.awaitingApproval; }
  async stop(): Promise<void> { this.ready = false; try { await Client.disconnect?.(); } catch { /* */ } }
}
