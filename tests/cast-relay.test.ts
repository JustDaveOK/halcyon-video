// Send-to-TV relay (tools/cast-server.mjs) against a mock Plex server.
//
//   node --experimental-strip-types --test tests/cast-relay.test.ts
//
// The mock records every request the relay makes so the Plex Companion command
// shape (play queue, transient token, playMedia + target header) is pinned.
// It cannot prove a real TV accepts the command — that needs the real TV.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
// @ts-expect-error — plain .mjs module, no type declarations
import { createCastRelay, readCastConfig, parseContainer, pickPlayer, normalizePlayers } from '../tools/cast-server.mjs';

const TOKEN = 'abcDEF1234567890xyz9';
const SERVER_ID = 'srv-machine-id-111';
const TV_ID = 'tv-client-id-222';

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders };
let seen: Seen[] = [];
let plexMode: { clientsXml?: boolean; clients?: unknown[]; companionCode?: string; clientsStatus?: number; noTransient?: boolean };
let plexSrv: http.Server;
let plexUrl = '';
let relaySrv: http.Server;
let relayUrl = '';
let config: ReturnType<typeof readCastConfig> = null;

const tv = { name: 'Living Room TV', host: '192.168.1.60', address: '192.168.1.60', port: 32500, machineIdentifier: TV_ID, product: 'Plex for Android', deviceClass: 'stb' };
const phone = { name: 'Dave Phone', machineIdentifier: 'phone-333', product: 'Plex for iOS', platform: 'iOS' };

function startPlex(): Promise<void> {
  plexSrv = http.createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    const path = (req.url ?? '').split('?')[0];
    const send = (code: number, body: string, type = 'application/json') => { res.statusCode = code; res.setHeader('Content-Type', type); res.end(body); };
    if (path === '/identity') return send(200, JSON.stringify({ MediaContainer: { size: 0, machineIdentifier: SERVER_ID, version: '1.41.0' } }));
    if (req.headers['x-plex-token'] !== TOKEN) return send(401, 'Unauthorized', 'text/plain');
    if (path === '/clients') {
      if (plexMode.clientsStatus) return send(plexMode.clientsStatus, 'nope', 'text/plain');
      const list = (plexMode.clients ?? [tv]) as Array<Record<string, unknown>>;
      if (plexMode.clientsXml) {
        const els = list.map((c) => `<Server ${Object.entries(c).map(([k, v]) => `${k}="${String(v).replace(/&/g, '&amp;')}"`).join(' ')} />`).join('');
        return send(200, `<?xml version="1.0" encoding="UTF-8"?><MediaContainer size="${list.length}">${els}</MediaContainer>`, 'text/xml');
      }
      return send(200, JSON.stringify({ MediaContainer: { size: list.length, Server: list } }));
    }
    if (path === '/playQueues' && req.method === 'POST') return send(200, JSON.stringify({ MediaContainer: { size: 1, playQueueID: 4242 } }));
    if (path === '/security/token') {
      return plexMode.noTransient ? send(404, 'no', 'text/plain') : send(200, JSON.stringify({ MediaContainer: { token: 'transient-token-xyz' } }));
    }
    if (path === '/player/playback/playMedia') {
      return send(200, `<Response code="${plexMode.companionCode ?? '200'}" status="${plexMode.companionCode && plexMode.companionCode !== '200' ? 'Error' : 'OK'}" />`, 'text/xml');
    }
    return send(404, 'not found', 'text/plain');
  });
  return new Promise((resolve) => plexSrv.listen(0, '127.0.0.1', () => { plexUrl = `http://127.0.0.1:${(plexSrv.address() as AddressInfo).port}`; resolve(); }));
}

function startRelay(): Promise<void> {
  relaySrv = http.createServer((req, res) => {
    createCastRelay(config)(req, res, () => { res.statusCode = 404; res.end('next'); });
  });
  return new Promise((resolve) => relaySrv.listen(0, '127.0.0.1', () => { relayUrl = `http://127.0.0.1:${(relaySrv.address() as AddressInfo).port}`; resolve(); }));
}

before(async () => { await startPlex(); await startRelay(); });
after(() => { plexSrv.close(); relaySrv.close(); });
beforeEach(() => {
  seen = [];
  plexMode = {};
  config = readCastConfig({ HALCYON_CAST_PLEX_URL: plexUrl, HALCYON_CAST_TARGET: 'Living Room TV' });
});

async function post(body: unknown, headers: Record<string, string> = { 'x-plex-token': TOKEN }) {
  const res = await fetch(`${relayUrl}/api/cast/play`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as Record<string, unknown>, raw: '' };
}

test('play: runs the Companion sequence and targets the TV through the server', async () => {
  const r = await post({ itemId: '7050', offsetMs: 90_000 });
  assert.equal(r.status, 200);
  assert.deepEqual({ ok: r.body.ok, player: r.body.player, q: r.body.playQueueID }, { ok: true, player: 'Living Room TV', q: 4242 });

  assert.deepEqual(seen.map((s) => `${s.method} ${s.url.split('?')[0]}`), [
    'GET /identity', 'GET /clients', 'POST /playQueues', 'GET /security/token', 'GET /player/playback/playMedia',
  ]);

  const queue = new URL(seen[2].url, 'http://x').searchParams;
  assert.equal(queue.get('type'), 'video');
  assert.equal(queue.get('uri'), `server://${SERVER_ID}/com.plexapp.plugins.library/library/metadata/7050`);

  const play = seen[4];
  const q = new URL(play.url, 'http://x').searchParams;
  assert.equal(play.headers['x-plex-target-client-identifier'], TV_ID);
  assert.equal(play.headers['x-plex-token'], TOKEN);
  assert.equal(q.get('key'), '/library/metadata/7050');
  assert.equal(q.get('offset'), '90000');
  assert.equal(q.get('machineIdentifier'), SERVER_ID);
  assert.equal(q.get('providerIdentifier'), 'com.plexapp.plugins.library');
  assert.equal(q.get('containerKey'), '/playQueues/4242?window=100&own=1');
  assert.equal(q.get('token'), 'transient-token-xyz');
  assert.equal(q.get('type'), 'video');
  assert.equal(q.get('protocol'), 'http');
  assert.equal(q.get('address'), '127.0.0.1');
  assert.equal(q.get('port'), new URL(plexUrl).port);
  assert.ok(q.get('commandID'));
});

test('play: the TV is told the player-facing Plex address when it differs', async () => {
  config = readCastConfig({ HALCYON_CAST_PLEX_URL: plexUrl, HALCYON_CAST_PLEX_PLAYER_URL: 'https://192.168.1.100:32400', HALCYON_CAST_TARGET: TV_ID });
  const r = await post({ itemId: '1' });
  assert.equal(r.status, 200);
  const q = new URL(seen.at(-1)!.url, 'http://x').searchParams;
  assert.deepEqual([q.get('protocol'), q.get('address'), q.get('port')], ['https', '192.168.1.100', '32400']);
});

test('play: works when Plex answers XML (older servers)', async () => {
  plexMode.clientsXml = true;
  const r = await post({ itemId: '7050' });
  assert.equal(r.status, 200);
  assert.equal(r.body.player, 'Living Room TV');
});

test('play: still sends when the server will not mint a transient token', async () => {
  plexMode.noTransient = true;
  const r = await post({ itemId: '7050' });
  assert.equal(r.status, 200);
  assert.equal(new URL(seen.at(-1)!.url, 'http://x').searchParams.has('token'), false);
});

test('play: with no target set, a single advertising player is used', async () => {
  config = readCastConfig({ HALCYON_CAST_PLEX_URL: plexUrl });
  assert.equal((await post({ itemId: '7050' })).status, 200);
});

test('play: with no target set and several players, refuses and lists them', async () => {
  config = readCastConfig({ HALCYON_CAST_PLEX_URL: plexUrl });
  plexMode.clients = [tv, phone];
  const r = await post({ itemId: '7050' });
  assert.equal(r.status, 409);
  assert.deepEqual(r.body.players, ['Living Room TV', 'Dave Phone']);
  assert.equal(seen.some((s) => s.url.includes('playMedia')), false);
});

test('play: named TV not advertising -> 404 with the names that are', async () => {
  plexMode.clients = [phone];
  const r = await post({ itemId: '7050' });
  assert.equal(r.status, 404);
  assert.deepEqual(r.body.players, ['Dave Phone']);
  assert.match(String(r.body.error), /Advertise as player/);
});

test('play: a Companion error code becomes a clear 502, not a silent success', async () => {
  plexMode.companionCode = '2000';
  const r = await post({ itemId: '7050' });
  assert.equal(r.status, 502);
  assert.match(String(r.body.error), /did not accept/);
});

test('auth: no token / malformed token -> 401 and nothing reaches Plex', async () => {
  assert.equal((await post({ itemId: '1' }, {})).status, 401);
  assert.equal((await post({ itemId: '1' }, { 'x-plex-token': 'bad token!' })).status, 401);
  assert.equal(seen.length, 0);
});

test('auth: a wrong but well-formed token is rejected by Plex itself', async () => {
  const r = await post({ itemId: '7050' }, { 'x-plex-token': 'wrongtoken12345678' });
  assert.equal(r.status, 401);
  assert.equal(seen.some((s) => s.url.includes('playMedia') || s.url.includes('playQueues')), false);
});

test('input: item id must be digits; oversize body and bad JSON are refused', async () => {
  for (const bad of ['7050/../../x', '', 'abc', '1 2', '99999999999999']) {
    assert.equal((await post({ itemId: bad })).status, 400, `itemId ${JSON.stringify(bad)}`);
  }
  const res = await fetch(`${relayUrl}/api/cast/play`, { method: 'POST', headers: { 'x-plex-token': TOKEN }, body: '{not json' });
  assert.equal(res.status, 400);
  const big = await fetch(`${relayUrl}/api/cast/play`, { method: 'POST', headers: { 'x-plex-token': TOKEN }, body: JSON.stringify({ itemId: '1', pad: 'x'.repeat(8192) }) });
  assert.equal(big.status, 413);
  assert.equal(seen.some((s) => s.url.includes('playQueues')), false);
});

test('boundary: cross-site requests are denied before any Plex call', async () => {
  const res = await fetch(`${relayUrl}/api/cast/play`, { method: 'POST', headers: { 'x-plex-token': TOKEN, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{"itemId":"1"}' });
  assert.equal(res.status, 403);
  assert.equal(seen.length, 0);
});

test('config: unset -> 501; unrelated paths fall through; wrong method -> 405', async () => {
  config = null;
  assert.equal((await post({ itemId: '1' })).status, 501);
  config = readCastConfig({ HALCYON_CAST_PLEX_URL: plexUrl });
  assert.equal((await fetch(`${relayUrl}/something-else`)).status, 404);
  assert.equal((await fetch(`${relayUrl}/api/cast/play`, { headers: { 'x-plex-token': TOKEN } })).status, 405);
});

test('players: lists what Plex advertises, with the configured target', async () => {
  plexMode.clients = [tv, phone];
  const res = await fetch(`${relayUrl}/api/cast/players`, { headers: { 'x-plex-token': TOKEN } });
  assert.equal(res.status, 200);
  const body = await res.json() as { players: Array<{ name: string }>; target: string };
  assert.deepEqual(body.players.map((p) => p.name), ['Living Room TV', 'Dave Phone']);
  assert.equal(body.target, 'Living Room TV');
});

test('secrets: the caller token never appears in any response body', async () => {
  for (const mode of [{}, { companionCode: '2000' }, { clients: [phone] }]) {
    plexMode = mode;
    const res = await fetch(`${relayUrl}/api/cast/play`, { method: 'POST', headers: { 'x-plex-token': TOKEN, 'content-type': 'application/json' }, body: '{"itemId":"7050"}' });
    assert.equal((await res.text()).includes(TOKEN), false);
  }
});

test('readCastConfig: only http(s) origins without credentials are accepted', () => {
  assert.equal(readCastConfig({}), null);
  assert.equal(readCastConfig({ HALCYON_CAST_PLEX_URL: 'file:///etc/passwd' }), null);
  assert.equal(readCastConfig({ HALCYON_CAST_PLEX_URL: 'http://user:pw@plex:32400' }), null);
  assert.deepEqual(readCastConfig({ HALCYON_CAST_PLEX_URL: 'http://plex:32400/some/path?x=1', HALCYON_CAST_TARGET: ' TV ' }),
    { base: 'http://plex:32400', playerBase: 'http://plex:32400', target: 'TV' });
});

test('parse helpers: JSON and XML containers, player picking', () => {
  assert.deepEqual(parseContainer('<MediaContainer size="1" playQueueID="9"><Video ratingKey="1"/></MediaContainer>').attrs, { size: '1', playQueueID: '9' });
  assert.equal(parseContainer('{"MediaContainer":{"token":"t","Server":[{"name":"A","machineIdentifier":"m"}]}}').children[0].name, 'A');
  assert.deepEqual(parseContainer(''), { attrs: {}, children: [] });
  const players = normalizePlayers(parseContainer('<MediaContainer><Server name="A &amp; B" machineIdentifier="m1" product="P"/><Server name="no-id"/></MediaContainer>'));
  assert.deepEqual(players, [{ name: 'A & B', machineIdentifier: 'm1', product: 'P', platform: '' }]);
  assert.equal(pickPlayer(players, 'a & b').machineIdentifier, 'm1');
});
