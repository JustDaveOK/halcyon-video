// Server-side "send to TV" relay (fork feature).
//
// Starts a Plex title on ANOTHER Plex app on the LAN (an Android TV, say) using
// Plex Companion, relayed through the Plex server: the browser (a Quest, a
// laptop) cannot call a TV's local API itself — mixed content, CORS, and a VR
// browser that is not on the TV's network path anyway.
//
// Trust boundary, same stance as tools/integration-proxy.mjs:
//   * The DESTINATION comes from operator env, never from the request.
//     HALCYON_CAST_PLEX_URL is the only host this file will ever talk to.
//   * The CALLER must hold a real Plex token for that server. It rides in the
//     X-Plex-Token header and is forwarded to Plex, which rejects it if it is
//     not valid — so an anonymous visitor cannot start anything on the TV.
//   * The item id is digits only; the player is picked by NAME / machine id
//     from the server's own /clients list and is never used to build a URL.
//
// Env:
//   HALCYON_CAST_PLEX_URL         http://192.168.1.100:32400   (required)
//   HALCYON_CAST_TARGET           player name or machine id    (optional if
//                                 exactly one player is advertising)
//   HALCYON_CAST_PLEX_PLAYER_URL  the address the TV should use to reach Plex,
//                                 when that differs from the one Halcyon uses
//                                 (e.g. Halcyon reaches Plex at http://plex:32400
//                                 inside Docker, the TV needs 192.168.1.100).
//
// Routes:
//   GET  /api/cast/players   -> { players: [{ name, machineIdentifier, product, platform }], target }
//   POST /api/cast/play      -> { itemId: "7050", offsetMs?: 0 }  => { ok, player }

const MAX_BODY = 4 * 1024;
const MAX_RESPONSE = 1024 * 1024;
const TIMEOUT_MS = 8000;
const LIBRARY_ID = 'com.plexapp.plugins.library';
const CONTROLLER_ID = 'halcyon-cast-relay';
const TOKEN_RE = /^[\w-]{8,128}$/;
const ITEM_RE = /^\d{1,12}$/;

/** Operator config from env, or null when the feature is not set up. */
export function readCastConfig(env = process.env) {
  const origin = (value) => {
    const raw = String(value ?? '').trim();
    if (!raw) return null;
    try {
      const u = new URL(raw);
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return null;
      return u.origin;
    } catch { return null; }
  };
  const base = origin(env.HALCYON_CAST_PLEX_URL);
  if (!base) return null;
  return {
    base,
    playerBase: origin(env.HALCYON_CAST_PLEX_PLAYER_URL) || base,
    target: String(env.HALCYON_CAST_TARGET ?? '').trim(),
  };
}

class CastError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function json(res, code, body) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(body));
}

function sameSite(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

async function readBounded(stream, max) {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > max) throw new CastError(413, 'Request too large');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

const decodeXml = (s) => s
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function xmlAttrs(raw) {
  const out = {};
  for (const m of raw.matchAll(/([\w:.-]+)="([^"]*)"/g)) out[m[1]] = decodeXml(m[2]);
  return out;
}

/**
 * Plex answers JSON when asked, but the Companion endpoints and some older
 * servers answer XML regardless. Both reduce to { attrs, children } where
 * children are the flat child elements ({ tag, ...attrs }).
 */
export function parseContainer(text) {
  const body = String(text ?? '').trim();
  if (!body) return { attrs: {}, children: [] };
  if (body[0] === '{') {
    const mc = JSON.parse(body).MediaContainer ?? {};
    const attrs = {};
    const children = [];
    for (const [key, value] of Object.entries(mc)) {
      if (Array.isArray(value)) {
        for (const item of value) if (item && typeof item === 'object') children.push({ tag: key, ...item });
      } else if (value === null || typeof value !== 'object') {
        attrs[key] = value;
      }
    }
    return { attrs, children };
  }
  const tags = [...body.matchAll(/<([A-Za-z][\w:-]*)\b([^>]*?)\/?>/g)];
  if (!tags.length) return { attrs: {}, children: [] };
  const [root, ...rest] = tags;
  return {
    attrs: xmlAttrs(root[2]),
    children: rest.map((m) => ({ tag: m[1], ...xmlAttrs(m[2]) })),
  };
}

/** Plex player entries from a /clients container, in the shape we hand out. */
export function normalizePlayers(container) {
  return container.children
    .filter((c) => c.machineIdentifier)
    .map((c) => ({
      name: String(c.name ?? ''),
      machineIdentifier: String(c.machineIdentifier),
      product: String(c.product ?? ''),
      platform: String(c.platform ?? c.deviceClass ?? ''),
    }));
}

/** Pick the configured player, or the only one advertising. */
export function pickPlayer(players, wanted) {
  const names = players.map((p) => p.name || p.machineIdentifier);
  if (wanted) {
    const w = wanted.toLowerCase();
    const hit = players.find((p) => p.machineIdentifier === wanted || p.name.toLowerCase() === w);
    if (hit) return hit;
    throw new CastError(404,
      `No Plex player called "${wanted}" is advertising. Open Plex on the TV and turn on "Advertise as player".`,
      { players: names });
  }
  if (players.length === 1) return players[0];
  if (!players.length) {
    throw new CastError(404,
      'No Plex players are advertising. Open Plex on the TV and turn on "Advertise as player".',
      { players: [] });
  }
  throw new CastError(409, 'More than one Plex player is advertising — set HALCYON_CAST_TARGET.', { players: names });
}

export function createCastRelay(config, { fetchImpl = fetch } = {}) {
  let commandId = 0;
  let playing = false;

  async function plex(path, token, { method = 'GET', headers = {} } = {}) {
    let res;
    try {
      res = await fetchImpl(config.base + path, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          Accept: 'application/json',
          'X-Plex-Token': token,
          'X-Plex-Client-Identifier': CONTROLLER_ID,
          'X-Plex-Product': 'Halcyon Video',
          ...headers,
        },
      });
    } catch {
      throw new CastError(502, 'Halcyon could not reach the Plex server (check HALCYON_CAST_PLEX_URL).');
    }
    const text = (await res.text()).slice(0, MAX_RESPONSE);
    if (res.status === 401 || res.status === 403) {
      throw new CastError(401, 'Plex rejected this sign-in.');
    }
    return { status: res.status, ok: res.ok, text };
  }

  const container = (r, what) => {
    if (!r.ok) throw new CastError(502, `Plex refused ${what} (HTTP ${r.status}).`);
    try { return parseContainer(r.text); } catch { throw new CastError(502, `Plex sent an unreadable answer for ${what}.`); }
  };

  async function listPlayers(token) {
    return normalizePlayers(container(await plex('/clients', token), 'the player list'));
  }

  async function play(token, itemId, offsetMs) {
    const identity = container(await plex('/identity', token), 'the server identity');
    const serverId = String(identity.attrs.machineIdentifier ?? '');
    if (!serverId) throw new CastError(502, 'Plex did not report a server id.');

    const player = pickPlayer(await listPlayers(token), config.target);

    const uri = `server://${serverId}/${LIBRARY_ID}/library/metadata/${itemId}`;
    const queue = container(await plex(
      `/playQueues?${new URLSearchParams({
        type: 'video', uri, shuffle: '0', repeat: '0', continuous: '0', includeChapters: '1', includeRelated: '1',
      })}`, token, { method: 'POST' }), 'the play queue');
    const queueId = queue.attrs.playQueueID;
    if (!queueId) throw new CastError(502, 'Plex did not create a play queue for that title.');

    // A short-lived token the TV can use to fetch the media. Optional: when the
    // server will not mint one the player falls back to its own sign-in.
    let transient = null;
    try {
      const t = await plex('/security/token?type=delegation&scope=all', token);
      if (t.ok) transient = parseContainer(t.text).attrs.token || null;
    } catch (e) {
      if (e instanceof CastError && e.status === 401) throw e;
    }

    const target = new URL(config.playerBase);
    const command = new URLSearchParams({
      providerIdentifier: LIBRARY_ID,
      machineIdentifier: serverId,
      protocol: target.protocol.replace(':', ''),
      address: target.hostname,
      port: target.port || (target.protocol === 'https:' ? '443' : '80'),
      offset: String(offsetMs),
      key: `/library/metadata/${itemId}`,
      type: 'video',
      containerKey: `/playQueues/${queueId}?window=100&own=1`,
      commandID: String(++commandId),
    });
    if (transient) command.set('token', String(transient));

    const result = await plex(`/player/playback/playMedia?${command}`, token, {
      headers: { Accept: 'application/xml', 'X-Plex-Target-Client-Identifier': player.machineIdentifier },
    });
    // Companion answers HTTP 200 with <Response code="200"> on success and
    // HTTP 200 with a non-200 `code` for a command it could not run.
    let code = null;
    try { code = parseContainer(result.text).attrs.code ?? null; } catch { /* not XML — judge by HTTP status */ }
    if (!result.ok || (code !== null && String(code) !== '200')) {
      throw new CastError(502,
        `The TV did not accept the play command (${code ?? 'HTTP ' + result.status}).`,
        { player: player.name });
    }
    return { ok: true, player: player.name || player.machineIdentifier, playQueueID: Number(queueId) || queueId };
  }

  return async (req, res, next) => {
    const pathname = String(req.url ?? '').split('?')[0];
    if (pathname !== '/api/cast/players' && pathname !== '/api/cast/play') return next();
    try {
      if (!sameSite(req)) throw new CastError(403, 'Cross-site request denied');
      if (!config) throw new CastError(501, 'Send to TV is not set up on this server (HALCYON_CAST_PLEX_URL is unset).');
      const token = String(req.headers['x-plex-token'] ?? '');
      if (!TOKEN_RE.test(token)) throw new CastError(401, 'A Plex token is required.');

      if (pathname === '/api/cast/players') {
        if (req.method !== 'GET') throw new CastError(405, 'Use GET');
        return json(res, 200, { players: await listPlayers(token), target: config.target || null });
      }

      if (req.method !== 'POST') throw new CastError(405, 'Use POST');
      let body;
      try { body = JSON.parse((await readBounded(req, MAX_BODY)).toString('utf8') || '{}'); } catch (e) {
        if (e instanceof CastError) throw e;
        throw new CastError(400, 'Invalid JSON');
      }
      const itemId = String(body?.itemId ?? '');
      if (!ITEM_RE.test(itemId)) throw new CastError(400, 'itemId must be a Plex item number.');
      const offsetMs = Number.isFinite(body?.offsetMs) ? Math.min(Math.max(Math.trunc(body.offsetMs), 0), 86_400_000) : 0;
      if (playing) throw new CastError(429, 'A send to the TV is already in progress.');
      playing = true;
      try { return json(res, 200, await play(token, itemId, offsetMs)); } finally { playing = false; }
    } catch (e) {
      if (e instanceof CastError) return json(res, e.status, { error: e.message, ...e.extra });
      return json(res, 500, { error: 'Send to TV failed unexpectedly.' });
    }
  };
}

export function castRelayPlugin(env = process.env) {
  const config = readCastConfig(env);
  if (config) {
    console.log(`[cast] Send-to-TV relay enabled for ${config.base}${config.target ? ` (player: ${config.target})` : ''}`);
  }
  const handler = createCastRelay(config);
  return {
    name: 'halcyon-cast-relay',
    configureServer(server) { server.middlewares.use(handler); },
    configurePreviewServer(server) { server.middlewares.use(handler); },
  };
}
