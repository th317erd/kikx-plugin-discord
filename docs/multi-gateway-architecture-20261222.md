# Discord multi-gateway: Phase 1 architecture map + proposed design

Date: 2026-12-22 · Repo `kikx-plugin-discord` · HEAD investigated **4973ca7** (one past `ea12f2f`; line numbers re-verified on both) · Core reference `wt-parity` @ 8cf14d34.

Author: discord-gateway-engineer. Investigation only: no token read or written, no deploy.

> **Concurrency note.** This repo was edited by another agent while I read it: HEAD moved `0b699e1` -> `ea12f2f`
> mid-investigation, and at last read `inbound-router.mjs` had uncommitted changes plus a new untracked
> `spec/mentions-spec.mjs` (a message-mentions feature). Every line number below was re-verified against `4973ca7`
> after that landed. I changed nothing in this repo but adding this document.

---

## 1. How it works today

### 1.1 Tokens: two doors that disagree

| Config path | Env key | Used for |
|---|---|---|
| `/kikx/discord/bot/token` | `KIKX_DISCORD_BOT_TOKEN` | legacy identity, the **default** gateway, fallback everywhere |
| `/kikx/discord/bots/<key>/token` | `KIKX_DISCORD_BOTS_<KEY>_TOKEN` | that bot's REST replies **and** its gateway |

Constants: `index.mjs:65` (`KIKX_DISCORD_BOT_TOKEN_PATH`), `:80` (prefix), `:81` (`LEGACY_BOT_KEY = 'default'`),
`:83` (`botTokenPath`). Env-name derivation is core's `envKeyFor` (`wt-parity/src/core/config/property-path.mjs:27`)
and is proved against the real function in `spec/channel-bot-token-spec.mjs:39-54`.

**Outbound identity** goes through `tokenForChannel()` (`index.mjs:232`), which reads ConfigStore via `readConfig`.
**Gateway discovery** reads `process.env` directly:

```js
// index.mjs:1239-1244
for (let [name, value] of Object.entries(process.env)) {
  let match = /^KIKX_DISCORD_BOTS_([A-Z0-9_]+)_TOKEN$/.exec(name);
  ...
  extraBots.push({ key: match[1].toLowerCase(), token: value.trim() });
}
```

Core forbids exactly this (`wt-parity/src/core/config/config-paths.mjs:72-73`: plugins read through the ConfigStore
"rather than process.env, which the architecture spec forbids outside this module"). Consequence: a token supplied
in `.env` works (env-loader copies it into `process.env`, `env-loader.mjs:143`), but the same token supplied via the
JSON env document or an `additionalSources` layer is **invisible to the gateway while still visible to
`discord:send`** — the bot can talk but not hear, with no error anywhere.

### 1.2 Gateway lifecycle, and why a dead bot is invisible

- `let gateway = null; let extraGateways = [];` — `index.mjs:829`.
- Default gateway from the legacy token, awaited — `index.mjs:1246-1262`.
- Extras: one `DiscordGateway` per discovered env key, `await extra.start()` inside `try/catch` —
  `index.mjs:1265-1284`; failures logged with their key (`:1284`).
- Shutdown stops every gateway — `index.mjs:1612-1613`.

**`start()` does not fail loudly.** `DiscordGateway.start()` catches its own rejections, latches `fatal`, returns
(`gateway.mjs:161-172`). Reproduced with a fake `fetch` returning 401:

```
start() threw?      NO - resolves normally
gw.status().fatal   {"code":401,"reason":"authentication failed: the bot token is wrong or was reset"}
gw.status().ready   false
log lines           ["error: gateway start refused: gateway url request failed: HTTP 401 ...",
                     "error: gateway fatal close 401: ..."]
```

So `index.mjs:1284`'s catch is dead code for the failure that matters, and the only record of a rejected bot token
is a console line plus a field on an object nothing reads.

**Health cannot see the fleet.** `gatewaySnapshot()` (`index.mjs:863-878`) reads `gateway` only; `extraGateways`
appears in exactly three places — declaration `:829`, push `:1282`, shutdown `:1612-1613`. `/health` reports one
`gatewayState`, one `botUserId`, one `socketOpen`. If Sans's gateway is dead the instance still says
`"gatewayState":"ready"`. **That is the shape of the reported symptom — "the Sans bot won't respond" — with nothing
in any health surface to point at it.**

**Router identity is single-tenant.** `botUserID: () => gateway?.status?.().userId || gateway?.userId || null`
(`index.mjs:1084`) gives the router the *legacy* bot's user id on every gateway, so own-message suppression for an
extra bot relies on `data.author.bot === true` rather than on identity. It holds for bot accounts today; the id
check simply does not apply to them.

### 1.3 Bindings

- `discord_channel_session(channel_id PK, session_id NOT NULL)` — `sql/001-channel-session.sql`.
- `bot_key TEXT NOT NULL DEFAULT 'default'` — `sql/005-channel-bot-key.sql:13-14`; indexes in `sql/006`.
- `loadChannelBindings()` coalesces concurrent callers, tolerates a lazy pool, and returns truthy only when the
  SELECT completed; `tokenForChannel()` awaits it before every identity decision, so a cut-over `UPDATE` is
  believed on the next send without a restart.

**`bot_key` no longer gates routing** (owner's correction in `ea12f2f`): a channel binds to a *session*, and
duplicate deliveries from two live gateways are settled by the exclusive `claimMessage()` INSERT. That is the
stronger arbiter and I agree with it. But `bot_key` is still the answer identity, and it is written by one path and
skipped by another:

- `/discord-bind` writes it — `channel-bindings.mjs:125`.
- **Auto-bind does not** — `index.mjs:977-978` inserts `(channel_id, session_id)` only, so a channel adopted by the
  configured auto-bind lands as `bot_key='default'` and replies there go out as the *legacy* bot whichever bot
  actually received the message.

### 1.4 The `/discord_bind` surface

Registered in core's `CommandRegistry` under hyphenated names — `channel-commands.mjs:166-168` — and the commands
correctly delegate authority, reload, read-back and the adoption guard to `discord:bind_channel` /
`discord:unbind_channel` / `discord:bindings`. **They are simply unreachable from Discord.** Four independent
reasons, each verified:

1. **Frame type is not routed to the slash parser.** Core registers that router for exactly `Type:UserMessage`
   (`wt-parity/src/core/commands/internal-commands.mjs:27`) and `Type:AgentMessage` (`:35`); `SelectorCompiler`
   compiles `Type:X` to a strict comparison (`selector-compiler.mjs:20-24`). Measured:
   ```
   slash router sees a DiscordFrame?  false
   slash router sees a UserMessage?   true
   ```
   The plugin writes `DiscordFrame` (`inbound-router.mjs:24`, registered at `index.mjs:906`), so the command
   registry is never consulted on a Discord message.
2. **The text does not begin with `/`.** `parseSlashCommand` requires a leading slash
   (`slash-command-frame-plugin.mjs:203-220`), and the router prefixes every frame with `[discord:<author>] `
   (`inbound-router.mjs:436`). Even with (1) fixed the parser sees `[discord:th317erd] /discord-bind ...` -> `null`.
3. **Underscore is not hyphen.** `normalizeCommandName` lowercases and strips `/`, never maps `_` to `-`
   (`command-registry.mjs:66-75`). Measured:
   ```
   /discord_bind #123 abc sans  -> "discord_bind" | matches registered "discord-bind": false
   /discord-bind #123 abc sans  -> "discord-bind" | matches registered "discord-bind": true
   ```
   The owner typed `/discord_bind`; that spelling matches nothing, on any surface.
4. **No Discord application command exists.** `grep 'applications/.*/commands'` over the plugin returns nothing:
   the plugin never registers a slash command with Discord, so Discord's client cannot offer it. The `/interactions`
   route does accept `APPLICATION_COMMAND` envelopes but feeds them to the *message* router, which drops them:
   ```
   APPLICATION_COMMAND dispatch -> {"handled":false,"reason":"empty_content_missing_intent"}
   plain message dispatch       -> {"handled":true,...}
   framed type/text             -> type "DiscordFrame", head "[discord:th317erd] /discord-bind #... sess-1 sans"
   ```

So `/discord-bind` is composer-only today: the operator must type it in the Kikx UI, never in Discord. That is
exactly the gap described as "this is exactly what `/discord_bind` was supposed to be for".

### 1.5 What the live instance actually runs

Local `:3098` (docker over `ssh://wyatt@127.0.0.1`), read-only:

- Image `kikx/kikx:20261221t2310z-kikx-2476c2be-...-discord-3e3159e-...` — plugin commit **3e3159e**, i.e. before
  multi-gateway (`0b699e1`) and before `ea12f2f`. **Multi-gateway is not running anywhere I can reach.**
- `GET /api/plugins/discord/health` -> `gatewayState:"ready"`, one `botUserId:1471348366305923102`,
  `socketOpen:true`, `inboundChannelID:1471361561955143773`. One identity, as 1.2 predicts.
- Container env keys include `KIKX_DISCORD_BOT_TOKEN`, `KIKX_DISCORD_PUBLIC_KEY`, `KIKX_DISCORD_INBOUND_*`,
  `KIKX_DISCORD_TRANSCRIBE_URL` — and **no `KIKX_DISCORD_BOTS_<KEY>_TOKEN` at all**, consistent with a silent fleet.
- Atlas was unreachable from this host (`atlas` = 192.168.1.10 in `/etc/hosts`; `:3099` refused on atlas,
  192.168.1.100 and 192.168.1.119). Nothing here describes atlas. **Unverified.**

### 1.6 Key-normalisation hazard

`BOT_KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/i` (`channel-bindings.mjs:24`) accepts `-` and `_`, but `envKeyFor`
collapses both to `_`:

```
bot_key "my-bot" -> KIKX_DISCORD_BOTS_MY_BOT_TOKEN
bot_key "my_bot" -> KIKX_DISCORD_BOTS_MY_BOT_TOKEN
collide: true
binding "my-bot" vs gateway-derived "my_bot" -> match: false
```

Two keys share one token, and the key recovered from the env *name* (`index.mjs:1241`) can never equal a binding
written with a hyphen. Routing no longer gates on `bot_key`, so nothing drops today; it is a trap for the first
hyphenated bot name.

---

## 2. Proposed design

Goal: N gateways, N identities, all observable, and `/discord_bind` usable from Discord.

### 2.1 A real bot registry instead of an env scan (new `bots.mjs`)

- New config key `/kikx/discord/bots` (`KIKX_DISCORD_BOTS`) = comma-separated bot keys. This is the part core
  cannot do for us: process-env keys are not enumerable through ConfigStore — `createProcessEnvProvider.entries()`
  yields nothing (`config-providers.mjs:27-31`) so `ConfigStore.list()` never sees them (`config-store.mjs:81-82`).
  An explicit list is the supported way to declare a dynamic set.
- Keep the `process.env` scan as a **union** source during migration so no operator must edit `.env` first, and emit
  one warning when a key is found by scan but absent from the list — making 1.1's asymmetry visible instead of silent.
- Token lookup always via `readConfig` (never `process.env`), so send and receive cannot disagree again.

### 2.2 Per-bot state, surfaced

`extraGateways` becomes `Map<key, {key, gateway, startedAt, lastError}>`, and `gatewaySnapshot()` grows:

```json
{ "key":"sans", "ready":false, "connectionState":"down", "userId":null,
  "attempt":1, "fatal":{"code":401,"reason":"authentication failed..."} }
```

`/health` keeps `gatewayState` as the **default** identity's state (unchanged contract for deploy.sh) and adds
`botsState: "ready" | "degraded" | "down"` (all ready / some ready / none). `/health` is anonymous and stays
credential-free: keys and state only, never tokens. `/status` (identity-gated) carries the full per-bot objects.

**Definition of done for the reported symptom:** a dead Sans gateway must make `/health` report `degraded` and name
`sans`, without reading a log file. Today it cannot.

### 2.3 Per-gateway identity in the router

Thread a per-gateway `botUserID` resolver into `DiscordInboundRouter` and use it in both `handle()` and
`handleEdit()`, instead of the instance-wide `gateway?.status().userId` (`index.mjs:1084`). This closes 1.2's latent
hole where an extra bot's own messages are filtered only by `author.bot`.

### 2.4 Auto-bind carries the receiving identity

```js
bindChannelSession: ({ channelID, sessionID, botKey }) => db().query(
  'INSERT INTO discord_channel_session (channel_id, session_id, bot_key) VALUES ($1,$2,$3)'
  + ' ON CONFLICT (channel_id) DO NOTHING', [channelID, sessionID, botKey ?? LEGACY_BOT_KEY])
```

`ON CONFLICT DO NOTHING` stays deliberately: an existing binding is an operator decision and must not be
overwritten by whichever gateway spoke first.

### 2.5 `/discord_bind` from Discord, three layers cheapest first

**(a) Aliases (no core change).** `registerCommand` already accepts `{aliases}` (`command-registry.mjs:9,17`):

```js
registerCommand('discord-bind', BindCommand, { aliases: ['discord_bind'] });
registerCommand('discord-bindings', BindingsCommand, { aliases: ['discord_bindings'] });
```

**(b) Let a Discord command line reach the registry.** Preferred, no core change: handle it in the transport.
Before framing, if the content starts with `/`, dispatch directly to the owning tool
(`discord:bind_channel` / `discord:unbind_channel` / `discord:bindings`) with
`actor = 'discord:' + authorID`, post the result back with `discord:send`, and do **not** frame the command. The
command layer exists only as a composer-parsable face of those tools, so nothing is lost — authority, reload,
read-back and the adoption guard are all in the tools. Put `parseDiscordCommandLine(text)` in `channel-commands.mjs`
beside `tokens()` so both entry points share one parser.
Alternative needing core support: register the slash router for `Type:DiscordFrame` (or a `commandText` accessor);
cleaner long-term but not landable from the plugin alone.

**(c) Register the commands with Discord.** `POST /applications/{id}/commands` at boot per bot, and route
`APPLICATION_COMMAND` interactions to the same dispatcher as (b) instead of into the message router (which answers
`empty_content_missing_intent`). This is the only layer that makes `/discord_bind` autocomplete in Discord's client,
which is where the owner looked for it.

Recommendation: ship (a)+(b) now, (c) as the immediate follow-up.

### 2.6 Tests to write first (failing-first)

1. `spec/multi-gateway-health-spec.mjs` — three bots, one with a 401 token: `/health` reports `degraded`, names the
   key, `bots` has three entries, and each entry's `userId` is its own.
2. `spec/bot-registry-spec.mjs` — a token available only through a non-env config source is still started.
   Negative control: the current `process.env` scan must fail this test.
3. `spec/auto-bind-identity-spec.mjs` — auto-bind from the `sans` gateway writes `bot_key='sans'`; a pre-existing
   binding is never overwritten.
4. `spec/discord-command-line-spec.mjs` — `[discord:x] /discord_bind #1 sess sans` binds and posts a result, and is
   not framed as a user message; both spellings resolve; an unauthorized author is refused, not bound.
5. Extend `spec/multi-gateway-spec.mjs` — keep `ea12f2f`'s claim arbitration exactly as is (it is correct); add
   only "two bots in one channel produce one frame and the reply uses the channel's bot_key".

---

## 3. Limits of this report

- Line numbers were verified against `4973ca7`; the repo was being edited concurrently (see the note at the top), so re-check before editing.
- Atlas was unreachable from this host — no claim is made about it.
- `:3098` runs plugin `3e3159e` (pre-multi-gateway), so the multi-gateway path has never been observed running.
  Everything about it here is read from source plus executed reproductions of the units (`DiscordInboundRouter`,
  `DiscordGateway`, `SelectorCompiler`, `envKeyFor`, `normalizeCommandName`).
- No bot token was read, printed, or modified; no deploy was run.

---

## 4. What was implemented (§2.1–§2.5), and how each is proved

Status: implemented in this working tree on top of `db7f723`; **not committed or pushed**
(checkpoint with the coordinator before either). Every claim below is backed by a spec that
fails against `db7f723` and passes here.

| Layer | File | Spec | Fail on `db7f723` | Pass |
|---|---|---|---|---|
| §2.1 bot registry, ConfigStore-first | `bots.mjs` (new), `index.mjs` | `spec/bot-registry-spec.mjs` | 0/4 | 4/4 |
| §2.2 per-bot state + `/health` fleet | `index.mjs` | `spec/multi-gateway-health-spec.mjs` | 1/4 | 4/4 |
| §2.3 per-gateway router identity | `inbound-router.mjs`, `index.mjs` | `spec/auto-bind-identity-spec.mjs` | 1/5 | 5/5 |
| §2.4 auto-bind carries `bot_key` | `inbound-router.mjs`, `index.mjs` | `spec/auto-bind-identity-spec.mjs` | 1/5 | 5/5 |
| §2.5 (a)+(b) `/discord_bind` from Discord | `channel-commands.mjs`, `index.mjs` | `spec/discord-command-line-spec.mjs` | 0/8 | 8/8 |
| fleet arbitration (unchanged) | — | `spec/multi-gateway-spec.mjs` | 3/3 | 5/5 |

### What changed, in one paragraph each

**§2.1.** `bots.mjs` owns discovery. A token VALUE is now always read through
`readConfig(/kikx/discord/bots/<key>/token)` — never off `process.env` — so the send path and
the gateway path resolve the same credential from the same door. The env scan survives only as
a *named* union source, because the process-env provider cannot enumerate its own keys: a key
found that way is still honoured and gets ONE warning telling the operator to declare it.
`db7f723`'s same-token dedupe is unchanged in effect and no longer invisible: the key appears
in the fleet as `shared-token` with a note instead of vanishing from every surface.

**§2.2/§2.3.** `/health` keeps `gatewayState` as the DEFAULT identity's state, byte-for-byte as
`deploy.sh` asserts it, and adds `botsState` (`ready|degraded|down`), `botsBroken` (the keys that
made it not-ready), and `bots` (per-bot `key/state/ready/userId/socketOpen/attempt/fatal/note`).
A 401'd Sans gateway now makes `/health` answer `degraded` with `botsBroken: ["sans"]` and the
latched `fatal` reason — the reported symptom, answerable without a log file. The router gained
`botUserIDFor(botKey)` behind one `botIdentity()` resolver shared by `handle()` and
`handleEdit()`, so a gateway suppresses its OWN messages by identity rather than relying on the
blanket `author.bot` flag.

**§2.4.** Auto-bind now writes `(channel_id, session_id, bot_key)` instead of dropping the
identity, so replies in an auto-bound channel go out as the bot that actually heard the message.
`ON CONFLICT (channel_id) DO NOTHING` is preserved and a pre-existing binding is not re-bound at
all — an operator's row wins.

**§2.5 (a)+(b).** `discord_bind`/`discord_unbind`/`discord_bindings` are registered as aliases, and
`parseDiscordCommandLine()` + `createDiscordCommandDispatcher()` let the transport hand a slash
line straight to the owning tool (`discord:bind_channel` / `unbind_channel` / `bindings`) as
`discord:<authorID>`, posting the tool's own answer back through `discord:send`. A handled command
is **not** framed into the session. All three delivery paths — default gateway, every fleet
gateway, and the `/interactions` route — go through one `handleDelivery()` (exposed as
`plugin.deliverEvent`); before this the HTTP route called `inbound.handle` directly, which is why
an `APPLICATION_COMMAND` envelope died as `empty_content_missing_intent`.

### Limits of this implementation

- **Layer (c) is not done.** Discord application commands are still not registered with Discord,
  so `/discord_bind` will not autocomplete in the client and the `/interactions` route still
  answers an `APPLICATION_COMMAND` envelope through the *message* shape. (b) makes a typed
  ` /discord_bind ...` *message* work; (c) makes the Discord UI offer it.
- **Nothing here is deployed.** These are source-level facts proved by specs that drive the real
  `setup()` entry with a fake WebSocket/fetch. No instance has been restarted, and the multi-bot
  path has still never been observed live.
- The ConfigStore is faked in the specs by a path map plus `envKeyFor`-equivalent env lookup,
  mirroring `createProcessEnvProvider` (`config-providers.mjs:16-33`) and the loader's
  `readConfig` fallback (`plugin-loader.mjs:651-656`). A live-config integration test would need
  a real ConfigStore.
