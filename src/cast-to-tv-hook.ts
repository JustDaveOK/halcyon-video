// Glue between the checkout handler in main.ts and cast-to-tv.ts: reads the
// setting and the title's server connection, which the pure module can't
// import. Kept separate so the pure module stays testable under `node --test`.
import type { Movie } from './providers/media-source-provider';
import { connectionForTitle } from './media-sources';
import { getSetting } from './settings';
import { CAST_SETTING_KEY, castCheckoutCore } from './cast-to-tv';

/** Called when checkout completes. Always ends in either the TV or `play()`. */
export function castCheckout(
  movie: Movie,
  hooks: { toast: (text: string) => void; home: () => void; play: () => unknown },
): Promise<'tv' | 'here'> {
  const conn = connectionForTitle(movie);
  return castCheckoutCore(movie, {
    enabled: getSetting<boolean>(CAST_SETTING_KEY) === true,
    conn: conn ? { kind: conn.source.kind, token: conn.token } : null,
    fetchImpl: (input, init) => fetch(input, init),
    ...hooks,
  });
}
