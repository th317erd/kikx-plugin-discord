'use strict';

// =============================================================================
// Where a Discord gateway is allowed to run
// =============================================================================
// Owner directive (2026-12-22): "The Discord gateway is ONLY supposed to go to
// atlas at kikx.taraani.org. The laptops should not have a gateway."
//
// Why this is a module and not a branch inside gatewayLoop: the rule is a
// topology fact, and a topology fact that lives inside a 1700-line transport is a
// topology fact nobody can test. resolveGatewayHost() is pure - it takes the
// declared values and returns a verdict - so the decision is provable without a
// socket, a database, or a particular machine, which is exactly what
// spec/gateway-topology-spec.mjs exercises.
//
// WHY AN ALLOWLIST, AND WHY FAIL-CLOSED
// -------------------------------------
// The measured alternative was a ban-list ("refuse wyatt-laptop"), which fails the
// moment a new laptop, a CI box, or a colleague's machine appears: the default is
// "allowed" and every new machine is a live gateway until someone remembers to add
// it. Measured evidence of that failure mode:
//
//   * index.mjs's enable switch is fail-OPEN on absence - an absent key means
//     enabled (the comment says so: "Absent or truthy = enabled").
//   * kikx-docker/compose.yml passes KIKX_DISCORD_GATEWAY_ENABLED: "${...:-}" -
//     an empty string, which is also enabled.
//   * kikx-docker/.env.example declares no Discord keys at all.
//
// So a fresh clone with a token opened a gateway on any machine. wyatt-laptop was
// REST-only because of ONE line in a gitignored .env file. Deleting that line, or
// copying the .env, would put a second IDENTIFY on the same bot token that atlas
// is using - which index.mjs itself documents as Discord's "session invalidated"
// storm (code 4000). The default has to be "no gateway", and the allowed host has
// to be named.
//
// WHY THE HOST IS DECLARED, NOT SNIFFED
// ------------------------------------
// There is no os.hostname() fallback, deliberately. The atlas instance runs inside
// a container (kikx-docker/compose.yml, network_mode: host) whose hostname is a
// container id, not "atlas" - so sniffing the kernel would deny the ONE host that
// is supposed to run the gateway, and the operator would "fix" it by disabling the
// gate. The host identity is configuration: an operator states which host this
// instance is, and the gate judges the statement against the allowlist.
//
// The escape hatch (/kikx/discord/gateway/allow-any-host) exists because a
// legitimate staging box will eventually need a gateway, and a rule with no escape
// hatch gets deleted rather than amended. It is never silent: every verdict carries
// allowAnyHost, /health publishes it, and the log line says so out loud.

/** The declared identity of the host this instance is running on. */
export const GATEWAY_HOST_PATH = '/kikx/discord/gateway/host';

/** Who is allowed to run a gateway. Comma or newline separated. */
export const GATEWAY_HOST_ALLOWLIST_PATH = '/kikx/discord/gateway/host-allowlist';

/** The escape hatch. Truthy = any host may run a gateway, and says so on /health. */
export const GATEWAY_ALLOW_ANY_HOST_PATH = '/kikx/discord/gateway/allow-any-host';

// The built-in allowlist: the one host that is supposed to carry the gateway.
// `atlas` is the machine's name, `kikx.taraani.org` is how it is reached - keeping
// both means the production deployment needs no new configuration key at all,
// whichever name its operator chose to write down.
export const DEFAULT_GATEWAY_HOSTS = Object.freeze(['atlas', 'kikx.taraani.org']);

// A host declaration is a NAME, not prose. Anything that is not a plain hostname is
// refused rather than trimmed into something that might accidentally match.
const HOST_PATTERN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

/** Normalise one host name for comparison. */
export function normalizeHost(value) {
  if (value === null || value === undefined) return null;
  let text = String(value).trim().toLowerCase();
  if (!text) return null;
  // A declared host may accidentally be written as a URL; accept the host part.
  text = text.replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
  return text || null;
}

/** Parse an allowlist value: comma, semicolon, whitespace or newline separated. */
export function parseAllowlist(value) {
  if (value === null || value === undefined) return [];
  let list = Array.isArray(value) ? value : String(value).split(/[\s,;]+/);
  let out = [];
  for (let entry of list) {
    let host = normalizeHost(entry);
    if (!host) continue;
    if (!out.includes(host)) out.push(host);
  }
  return out;
}

/** Truthiness for the escape hatch, matching the plugin's other boolean config. */
export function isTruthyFlag(value) {
  if (value === true) return true;
  if (value === false || value === null || value === undefined) return false;
  if (typeof value === 'number') return value !== 0;
  let text = String(value).trim().toLowerCase();
  return text === 'true' || text === '1' || text === 'yes' || text === 'on';
}

/**
 * The whole decision, pure.
 *
 * @param {object} input
 * @param {string|null} input.host          declared identity of this host
 * @param {string[]|string|null} input.allowlist  hosts permitted to run a gateway
 * @param {boolean|string|number} input.allowAnyHost  operator escape hatch
 * @returns {{allowed:boolean,host:string|null,allowlist:string[],allowAnyHost:boolean,reason:string}}
 */
export function resolveGatewayHost({ host = null, allowlist = null, allowAnyHost = false } = {}) {
  let declared = normalizeHost(host);
  let hosts = parseAllowlist(allowlist);
  // An empty/absent allowlist falls back to the built-in one. It is NOT "allow all":
  // a typo'd empty string must not open every machine on the network.
  if (hosts.length === 0) hosts = DEFAULT_GATEWAY_HOSTS.slice();
  let hatch = isTruthyFlag(allowAnyHost);

  if (hatch) {
    return {
      allowed: true,
      host: declared,
      allowlist: hosts,
      allowAnyHost: true,
      reason: declared
        ? `gateway host gate bypassed by config (/kikx/discord/gateway/allow-any-host is on) for host ${declared}`
        : 'gateway host gate bypassed by config (/kikx/discord/gateway/allow-any-host is on); no host declared',
    };
  }

  if (!declared) {
    return {
      allowed: false,
      host: null,
      allowlist: hosts,
      allowAnyHost: false,
      reason: 'no gateway host declared: set /kikx/discord/gateway/host (KIKX_DISCORD_GATEWAY_HOST) to this instance\'s host name; only '
        + hosts.join(', ') + ' may run a gateway',
    };
  }

  if (!HOST_PATTERN.test(declared)) {
    return {
      allowed: false,
      host: declared,
      allowlist: hosts,
      allowAnyHost: false,
      reason: `declared gateway host ${JSON.stringify(declared)} is not a plain host name`,
    };
  }

  // Exact match only. No suffix matching, no wildcard, no "starts with atlas":
  // `atlas-laptop` and `not-atlas` must not inherit atlas's permission.
  if (!hosts.includes(declared)) {
    return {
      allowed: false,
      host: declared,
      allowlist: hosts,
      allowAnyHost: false,
      reason: `gateway host ${declared} is not in the gateway host allowlist (${hosts.join(', ')}); '
        + 'the Discord gateway runs on atlas only (owner rule 2026-12-22)`,
    };
  }

  return {
    allowed: true,
    host: declared,
    allowlist: hosts,
    allowAnyHost: false,
    reason: `gateway host ${declared} is allowed`,
  };
}

/**
 * Read the three config values and return the verdict. Config access is injected so
 * this is testable, and so a read that throws cannot open a gateway (fail-closed).
 */
export async function readGatewayHostVerdict(readConfig) {
  let read = async (path) => {
    try {
      return await readConfig(path, null);
    } catch (_error) {
      // A config source that throws is not permission to run a gateway.
      return null;
    }
  };
  let [host, allowlist, allowAnyHost] = await Promise.all([
    read(GATEWAY_HOST_PATH),
    read(GATEWAY_HOST_ALLOWLIST_PATH),
    read(GATEWAY_ALLOW_ANY_HOST_PATH),
  ]);
  return resolveGatewayHost({ host, allowlist, allowAnyHost });
}

export default { resolveGatewayHost, readGatewayHostVerdict };
