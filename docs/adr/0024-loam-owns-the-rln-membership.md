# 24. Loam owns the RLN membership, and shows the quota

- **Status:** accepted (2026-12-04)
- **Date:** 2026-12-04
- **Builds on:** [0018](0018-rln-readiness-traffic-under-rate-limiting-nullifier.md) (RLN readiness)

## Context

On the v0.4 network (`logos.test` preset, registry `logos:testnet:e7224061…`) every message a node
publishes can carry an RLN proof made from an on-chain membership. A membership allows a fixed number of
messages per 10-minute epoch (100 by default); all apps on one node share it. Validation is off
network-wide today, so messages without proofs still travel. That will change.

What we have (2026-12-04):

- **Desktop:** loam_core asks `rln_module.get_memberships` when it creates the node. With an active
  membership it creates the node with RLN on; with none, with RLN off, so sends don't fail for the
  minutes a claim takes. A node created with RLN off never asks for a membership itself, so in practice
  a desktop only has RLN if someone claimed one by hand (the RLN membership UI, or
  `ensure_membership`). A membership claimed later applies at the next Basecamp start (a v0.4 node
  can't be made again with another config).
- **Claiming is free and quick:** `rln_module.ensure_membership(registry, "[]")` asks the network's
  membership allocator first. A headless node had an active membership (rate 100) in about 3 minutes
  (2026-12-03). Our own gifter (gk-gifter on the VPS) serves Arcade games and isn't needed here.
- **Phone:** no rln_module on Android, so the phone sends without proofs. On delivery v0.41 the
  lightpush *client* attaches the proof (`attachProof(node.rlnPlugin, …)` in
  `waku_node/lightpush.nim`). A service node does not prove for a phone, so relaying through a hub or a
  home server is no way around it: **the phone needs its own membership and makes its own proofs.**
- **Measured cost:** with the loam-sync pacer (ADR 0021 there) two Qaku nodes with four rooms each
  used 9 and 15 of 100 in a busy epoch, 0–3 when idle. One message = one unit.

## Decision

**Loam controls the membership; apps never touch RLN.** Loam is the one node on a device, so it is the
one place that holds the membership, spends the quota and can tell the user about it.

1. **Claim automatically, on both platforms.** When there is no live membership, Loam calls
   `ensure_membership(registry, "[]")` in the background and follows `membership_state_changed` /
   `get_membership_state` (pending → active, or the provisioning step and its detail). No user action
   and no funding: the public allocator pays. If the allocator refuses, Loam shows why and retries
   later (hourly); it never asks the user to fund a payer account.
2. **Desktop applies it at the next start.** The node keeps running without RLN until then; the Loam
   view says "RLN: active, applies at next start". (If delivery gains a way to switch RLN on in a
   running node, use it.)
3. **Phone: same membership flow, proofs on the device.** The Loam app bundles librln (zerokit v2,
   already cross-built for arm64) and the RLN plugin delivery v0.41 mounts; the membership key lives
   in the app's private storage (Android Keystore-wrapped), never in a client app. Proof time on a
   phone is unknown: measure it first (median and p95 per proof on a mid-range phone) before release.
4. **Show it.** Loam's UI (desktop loam_ui, the Android app) gets an RLN card:
   - membership state (none / claiming: <step> / active until <date> / expired), rate limit;
   - this epoch: sent / limit and remaining (`get_epoch_quota`), time to the next epoch;
   - per app: messages this epoch (Loam counts sends per client app; add it where missing);
   - a warning at 80 % of the epoch's limit, and "over quota: sends held until <time>" when spent.
   loam_core exposes it as `metricsJson().rln` (object, replacing today's string) and the Android
   service as the same JSON over AIDL, so every client app can show a small "budget" line too.
5. **Pace, don't drop.** When `remaining` hits 0 Loam holds sends until the next epoch (a short
   queue, newest kept) instead of publishing messages that will be dropped; apps already repair gaps
   with their catch-up.

## Consequences

- A desktop that claims on first run publishes with RLN from its second start. Václav's Basecamp
  today most likely sends without proofs (no claim was ever made).
- The phone work is the large part: delivery's RLN plugin + librln in the Loam APK, membership
  storage, proof timing. Desktop claim + the RLN card come first.
- One membership per device is shared by every app on it; the per-app line in the card is how a
  misbehaving app gets noticed.
- Open: whether the allocator rate-limits claims per IP (a household behind one NAT); what happens to
  a membership when the 90-day validity ends (renew = claim again?).
