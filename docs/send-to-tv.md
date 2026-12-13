# Send to TV (fork feature)

Pick a tape in the store (flat or in VR), walk it to the counter, check out —
and the film starts on a Plex player elsewhere on your network (the living-room
TV) instead of in the browser window. You land back at the store entrance.

If anything fails — the setting is off, the title is a series or from Jellyfin,
the relay isn't configured, the TV doesn't answer — Halcyon falls back to the
normal in-window playback, so checkout never leaves you without a film.

## How it works

The browser can't talk to a TV's local API (mixed content, CORS, and a headset
browser isn't on that path anyway), so Halcyon's own server relays it:

```
checkout complete → POST /api/cast/play (Halcyon server)
                  → Plex server: create play queue, then
                    /player/playback/playMedia + X-Plex-Target-Client-Identifier
                  → Plex relays the Companion command to the TV's Plex app
```

The relay lives in `tools/cast-server.mjs`; the browser side is
`src/cast-to-tv.ts` (pure logic, tested) and `src/cast-to-tv-hook.ts` (glue).

## Setup

1. **On the TV**: open the Plex app and make sure *Advertise as player* is on
   (Settings in the Plex app). Leave the app open — it has to be running to be
   a target. Check the TV appears on your Plex server at
   `http://<plex-ip>:32400/clients?X-Plex-Token=<token>`.
2. **On the Halcyon server**, set (docker-compose `environment:` or `.env`):

   | Variable | Meaning |
   | --- | --- |
   | `HALCYON_CAST_PLEX_URL` | Plex address *as Halcyon's server reaches it*, e.g. `http://192.168.1.100:32400`. Required — unset means the feature is off. |
   | `HALCYON_CAST_TARGET` | The TV's name (as Plex lists it) or machine id. Optional when exactly one player is advertising. |
   | `HALCYON_CAST_PLEX_PLAYER_URL` | Plex address *as the TV reaches it*, if different (e.g. Halcyon uses `http://plex:32400` inside Docker, the TV needs `http://192.168.1.100:32400`). Defaults to `HALCYON_CAST_PLEX_URL`. |

3. **In the store**: Settings → Playback → *Send Checkouts to TV (Plex)* → on.
   The toggle is per-device, so a laptop in another room won't start films on the
   living-room TV.

## Security

* The destination is fixed by the operator env vars. The request only carries a
  numeric Plex item id.
* The caller must present a valid Plex token for that server (the one Halcyon
  already holds after sign-in). It is sent in a header, forwarded to Plex, and
  Plex rejects it if it isn't valid — so an anonymous visitor can't drive the TV.
* As with the other server-side controls: don't expose Halcyon to the public
  internet. Anyone with a valid Plex token for your server can start a film.

## Limits (v1)

* Plex only (Jellyfin/Emby have no Companion equivalent here); movies only — a
  series falls back to normal playback.
* Starts from the beginning (no resume offset yet).
* Needs the TV's Plex app to support Companion remote control. Plex has been
  moving away from it, so test with your own TV and Plex app version.
* If Plex is set to *require* secure connections, a TV may refuse a plain
  `http://` server address; point `HALCYON_CAST_PLEX_PLAYER_URL` at an https
  address if so. (Untested.)

## Tests

```
node --experimental-strip-types --test tests/cast-relay.test.ts tests/cast-to-tv.test.ts
```

The relay tests run against a mock Plex server and pin the exact request
sequence. They can't prove that a real TV accepts the command.
