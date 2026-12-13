// "Send to TV" — the browser half (fork feature). See tools/cast-server.mjs for
// the server half and docs/send-to-tv.md for setup.
//
// When the visitor checks a film out at the counter and the setting is on, the
// film starts on a Plex player elsewhere on the network (the living-room TV)
// instead of in this window, and the visitor is sent back to the store
// entrance. Anything that goes wrong — setting off, a Jellyfin title, a series,
// no relay configured, the TV not answering — falls back to the normal
// in-window playback, so checkout can never strand the visitor with no film.
//
// Deliberately has NO value imports (type imports only): it must run under
// `node --test` type-stripping, like playback-flow.ts. The glue that reads the
// setting and the connection lives in cast-to-tv-hook.ts.

export const CAST_SETTING_KEY = 'bb_cast_to_tv';

export interface CastTitle {
  id: string;
  isSeries?: boolean;
  game?: boolean;
  streaming?: boolean;
}

export type CastResult =
  | { ok: true; player: string }
  | { ok: false; error: string };

/** The Plex item number to send, or null when this title can't be sent.
 *  Plex only (Jellyfin/Emby have no Companion), movies only for now. */
export function castableItemId(title: CastTitle, providerKind: string | undefined): string | null {
  if (providerKind !== 'plex') return null;
  if (title.isSeries || title.game || title.streaming) return null;
  return /^\d{1,12}$/.test(title.id) ? title.id : null;
}

/** Ask the relay to start `itemId` on the TV. Never throws. */
export async function requestCast(
  fetchImpl: typeof fetch,
  token: string,
  itemId: string,
  offsetMs = 0,
): Promise<CastResult> {
  try {
    const res = await fetchImpl('/api/cast/play', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Plex-Token': token },
      body: JSON.stringify({ itemId, offsetMs }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await res.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>;
    if (res.ok && body.ok === true) return { ok: true, player: String(body.player ?? 'the TV') };
    return { ok: false, error: typeof body.error === 'string' ? body.error : `HTTP ${res.status}` };
  } catch {
    return { ok: false, error: 'the relay did not answer' };
  }
}

export interface CastCheckoutDeps {
  enabled: boolean;
  /** The title's media-server connection, or null (demo store). */
  conn: { kind: string; token: string } | null;
  fetchImpl: typeof fetch;
  toast: (text: string) => void;
  /** Send the visitor back to the store entrance (the cast succeeded). */
  home: () => void;
  /** Normal in-window playback. */
  play: () => unknown;
}

/** Checkout just completed for `title`. Resolves to where the film went. */
export async function castCheckoutCore(title: CastTitle, deps: CastCheckoutDeps): Promise<'tv' | 'here'> {
  const itemId = deps.enabled && deps.conn ? castableItemId(title, deps.conn.kind) : null;
  if (!itemId || !deps.conn) {
    deps.play();
    return 'here';
  }
  const result = await requestCast(deps.fetchImpl, deps.conn.token, itemId);
  if (result.ok) {
    deps.toast(`Now playing on ${result.player}. Enjoy the movie!`);
    deps.home();
    return 'tv';
  }
  deps.toast(`Couldn't send it to the TV (${result.error}). Playing it here instead.`);
  deps.play();
  return 'here';
}
