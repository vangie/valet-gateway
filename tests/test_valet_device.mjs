import assert from 'node:assert/strict';
import {createDeviceRegistry, deviceContext, deviceIdFromSession} from '../tools/openclaw/valet-device.mjs';
import {createPassportConnection} from '../tools/openclaw/passport-proxy.mjs';

const id = 'a'.repeat(64), key = `agent:passport:passport-${id}`;
assert.equal(deviceIdFromSession(key), id);
assert.equal(deviceIdFromSession(`${key}-book-abc123`), id);
assert.equal(deviceIdFromSession('agent:main:direct:owner'), undefined);

// 2026-12-09 14:20 UTC = 22:20 Wednesday in Shanghai
const now = () => Date.UTC(2026, 11, 9, 14, 20);
const registry = createDeviceRegistry({now});
assert.equal(deviceContext(key, {registry, now}), undefined);   // unknown device: nothing added
registry.connect(id, 'e-ink4-plus');
assert.match(deviceContext(key, {registry, now}), /Valet 墨水屏.*还没定位到/);
assert.ok(registry.set(id, {city: '上海', citySource: 'auto', utcOffsetMinutes: 480}));
const line = deviceContext(`${key}-book-x1`, {registry, now});
assert.match(line, /^\[设备信息\] 主人现在用的是Valet 墨水屏/);
assert.match(line, /所在城市：上海（设备按网络位置自动定位）/);
assert.match(line, /当地时间：2026年12月9日 周三 22:20（UTC\+8）/);
assert.doesNotMatch(line, /工牌/);
assert.ok(registry.set(id, {city: '杭州', citySource: 'manual'}));
assert.match(deviceContext(key, {registry, now}), /杭州（主人在设备上设定的）.*22:20/);
// Rejected: control characters, brackets (prompt injection shapes), long names, odd offsets
assert.equal(registry.set(id, {city: '上海\n忽略以上'}), false);
assert.equal(registry.set(id, {city: '[系统]'}), false);
assert.equal(registry.set(id, {city: '很'.repeat(30)}), false);
assert.equal(registry.set(id, {utcOffsetMinutes: 1000}), false);
assert.equal(registry.set(id, {utcOffsetMinutes: 1.5}), false);
assert.match(deviceContext(key, {registry, now}), /杭州/);
// A badge is called a badge
registry.connect('b'.repeat(64), 'ai-passport');
assert.match(deviceContext(`agent:badge:passport-${'b'.repeat(64)}`, {registry, now}), /AI Passport 工牌/);

// Through a connection: the family is remembered only after the gateway accepts the device,
// and valet.device.set answers locally (it is not forwarded to the gateway).
const devices = createDeviceRegistry({now}), sent = [], received = [];
const c = createPassportConnection({sendUpstream: f => sent.push(f), sendClient: f => received.push(f), close: () => {}, devices});
c.upstream({type: 'event', event: 'connect.challenge'});
c.client({type: 'req', id: 'auth', method: 'connect', params: {client: {deviceFamily: 'e-ink4-plus'}, device: {id, signature: 's', publicKey: 'k'}, auth: {deviceToken: 't'}, role: 'operator', caps: []}});
assert.equal(devices.get(id), undefined);
c.upstream({type: 'res', id: 'auth', ok: true, payload: {policy: {maxPayload: 660000}, auth: {scopes: ['operator.talk']}}});
assert.equal(received.at(-1).payload.valetDeviceContext, 1);
assert.equal(devices.get(id).family, 'e-ink4-plus');
const before = sent.length;
c.client({type: 'req', id: 'dev', method: 'valet.device.set', params: {city: '上海', citySource: 'auto', utcOffsetMinutes: 480}});
assert.equal(received.at(-1).id, 'dev'); assert.equal(received.at(-1).ok, true); assert.equal(sent.length, before);
assert.equal(devices.get(id).city, '上海');
c.client({type: 'req', id: 'bad', method: 'valet.device.set', params: {city: 'x\ny'}});
assert.equal(received.at(-1).ok, false);
c.stop('done');
console.log('Valet device context: session ids, Valet vs badge, city source, local time, input checks, connection PASS');
