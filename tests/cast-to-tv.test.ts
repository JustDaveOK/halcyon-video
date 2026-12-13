// Send-to-TV browser logic (src/cast-to-tv.ts): which titles go to the TV, and
// that EVERY failure falls back to normal playback.
//
//   node --experimental-strip-types --test tests/cast-to-tv.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { castableItemId, requestCast, castCheckoutCore, CAST_SETTING_KEY, type CastCheckoutDeps } from '../src/cast-to-tv.ts';

const movie = { id: '7050' };
const conn = { kind: 'plex', token: 'abcDEF1234567890xyz9' };

function deps(over: Partial<CastCheckoutDeps> = {}) {
  const log: string[] = [];
  const d: CastCheckoutDeps = {
    enabled: true,
    conn,
    fetchImpl: (async () => new Response(JSON.stringify({ ok: true, player: 'Living Room TV' }), { status: 200 })) as typeof fetch,
    toast: (t) => log.push(`toast:${t}`),
    home: () => log.push('home'),
    play: () => log.push('play'),
    ...over,
  };
  return { d, log };
}

test('castableItemId: Plex movies only', () => {
  assert.equal(castableItemId({ id: '7050' }, 'plex'), '7050');
  assert.equal(castableItemId({ id: '7050' }, 'jellyfin'), null);
  assert.equal(castableItemId({ id: '7050' }, undefined), null);
  assert.equal(castableItemId({ id: '7050', isSeries: true }, 'plex'), null);
  assert.equal(castableItemId({ id: '7050', game: true }, 'plex'), null);
  assert.equal(castableItemId({ id: '7050', streaming: true }, 'plex'), null);
  assert.equal(castableItemId({ id: 'abc-123' }, 'plex'), null);
});

test('setting key matches the registered setting', () => {
  assert.equal(CAST_SETTING_KEY, 'bb_cast_to_tv');
});

test('success: toast, go home, do NOT play locally', async () => {
  const { d, log } = deps();
  assert.equal(await castCheckoutCore(movie, d), 'tv');
  assert.deepEqual(log, ['toast:Now playing on Living Room TV. Enjoy the movie!', 'home']);
});

test('setting off: plays here, never calls the relay', async () => {
  let called = false;
  const { d, log } = deps({ enabled: false, fetchImpl: (async () => { called = true; return new Response('{}'); }) as typeof fetch });
  assert.equal(await castCheckoutCore(movie, d), 'here');
  assert.deepEqual(log, ['play']);
  assert.equal(called, false);
});

test('not eligible (series / Jellyfin / demo store): plays here silently', async () => {
  for (const [title, c] of [[{ id: '1', isSeries: true }, conn], [movie, { kind: 'jellyfin', token: 't' }], [movie, null]] as const) {
    const { d, log } = deps({ conn: c });
    assert.equal(await castCheckoutCore(title, d), 'here');
    assert.deepEqual(log, ['play']);
  }
});

test('relay error: tells the visitor why and plays here', async () => {
  const { d, log } = deps({ fetchImpl: (async () => new Response(JSON.stringify({ error: 'No Plex players are advertising.' }), { status: 404 })) as typeof fetch });
  assert.equal(await castCheckoutCore(movie, d), 'here');
  assert.equal(log.length, 2);
  assert.match(log[0], /^toast:Couldn't send it to the TV \(No Plex players are advertising\.\)/);
  assert.equal(log[1], 'play');
});

test('network failure, HTML error page, timeout: all fall back to playing here', async () => {
  const cases: Array<typeof fetch> = [
    (async () => { throw new TypeError('network'); }) as typeof fetch,
    (async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })) as typeof fetch,
    (async () => { throw new DOMException('timeout', 'TimeoutError'); }) as typeof fetch,
  ];
  for (const fetchImpl of cases) {
    const { d, log } = deps({ fetchImpl });
    assert.equal(await castCheckoutCore(movie, d), 'here');
    assert.equal(log.at(-1), 'play');
    assert.equal(log.includes('home'), false);
  }
});

test('requestCast: sends the token as a header, never in the URL or body', async () => {
  let seen: { url: string; init: RequestInit } | null = null;
  const fetchImpl = (async (url: string, init: RequestInit) => { seen = { url, init }; return new Response('{"ok":true,"player":"TV"}'); }) as unknown as typeof fetch;
  assert.deepEqual(await requestCast(fetchImpl, conn.token, '7050', 1500), { ok: true, player: 'TV' });
  assert.equal(seen!.url, '/api/cast/play');
  assert.equal((seen!.init.headers as Record<string, string>)['X-Plex-Token'], conn.token);
  assert.equal(String(seen!.init.body).includes(conn.token), false);
  assert.deepEqual(JSON.parse(String(seen!.init.body)), { itemId: '7050', offsetMs: 1500 });
});
