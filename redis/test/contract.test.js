// Contract: the real adapters of tv3ws and aop-shell against the functions on a
// real Redis (the doubles of the unit tests mimic only the effect). What each
// service writes passes the schema, and data outside it comes back as
// TV30SCHEMA. Run by run.sh contract.
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { connect } = require('./resp');

const TV30 = path.join(__dirname, '..', '..', '..');
const TV3WS = path.join(TV30, 'tv3ws');
const AOP = path.join(TV30, 'aop-shell');

// Read when tv3ws issues an access token.
process.env.JWT_SECRET = 'tv30-test-secret';
process.env.JWT_ISSUER = 'GenericIssuer';
// An image of the avatar set, as the load of every start writes it
// (infra/redis/emit_seed.py).
const AVATAR = 'blue.svg';
const SVG_BLUE = '<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><rect width="100" height="100" rx="30" fill="#4d5b7c"/></svg>';
// A refusal by the function: ioredis rejects with a ReplyError whose message
// is the Redis error.
const SCHEMA_REFUSAL = { message: /^TV30SCHEMA / };

// tv3ws is TypeScript: the ts-node of tv3ws itself, transpile only.
require(path.join(TV3WS, 'node_modules', 'ts-node')).register({
    project: path.join(TV3WS, 'tsconfig.json'), transpileOnly: true,
});
// The broker is not part of the contract: the mqtt-client of tv3ws, which
// the projection of 100.0 loads, is a double that drops what it gets.
const Module = require('module');
const mqttFile = require.resolve(path.join(TV3WS, 'src', 'mqtt-client.ts'));
const mqttDouble = new Module(mqttFile);
mqttDouble.filename = mqttFile;
mqttDouble.loaded = true;
mqttDouble.exports = {
    __esModule: true,
    default: { publish() {}, addTopicHandler() {}, removeTopicHandler() {} },
    TOPICS: {},
};
require.cache[mqttFile] = mqttDouble;
const tv = require(path.join(TV3WS, 'src', 'redis-functions.ts'));
const tvRedis = require(path.join(TV3WS, 'src', 'redis-client.ts')).default;
const auth = require(path.join(TV3WS, 'src', 'modules', 'auth-manager', 'manager.ts'));
const aop = require(path.join(AOP, 'src', 'redis-functions.js'));
const aopRedis = require(path.join(AOP, 'src', 'redis-client.js'));
const profiles = require(path.join(AOP, 'src', 'modules', 'profile-manager', 'service.js'));

let r;

before(async () => {
    r = await connect();
    await r('FLUSHALL');
    await r('FCALL', 'tv30_avatar_write', 0, AVATAR, 'Azul', 'image/svg+xml', SVG_BLUE);
});
after(async () => {
    await tvRedis.quit();
    await aopRedis.quit();
    await r.close();
});

test('sessao: o perfil corrente pelo tv3ws (C.6.14.4) e pela AoP; o servico corrente pela AoP', async () => {
    await tv.sessionUser('');
    await tv.sessionUser('c3167a18-5dc5-4a6e-9b1d-3f2a7c5e8d10');
    await aop.sessionUser('c3167a18-5dc5-4a6e-9b1d-3f2a7c5e8d10');
    await aop.sessionService({ serviceContextId: 'urn:tv30:service:users-test', serviceName: 'Users', serviceId: 1001 });
    assert.equal(await r('GET', 'session:current-service-id'), 'urn:tv30:service:users-test');
    assert.equal((await r('HGETALL', 'session:current-service')).length, 6);
    await assert.rejects(tv.sessionUser('x'.repeat(65)), SCHEMA_REFUSAL);
    await assert.rejects(aop.sessionService({ serviceContextId: 'urn:a', serviceName: '', serviceId: 'x' }), SCHEMA_REFUSAL);
    await aop.sessionServiceClear();
    assert.equal(await r('GET', 'session:current-service-id'), '');
    assert.equal(await r('EXISTS', 'session:current-service'), 0);
    await aop.sessionService({ serviceContextId: 'urn:tv30:service:users-test', serviceName: '', serviceId: '' });
    assert.deepEqual(await audit(), []);
});

test('tv3ws: auth-manager de verdade (autorizar, emitir e rotacionar, bloquear, incluir no boot)', async () => {
    const ok = 'f81d4fae-7dec-11d0-a765-00a0c91e6bf6';
    await auth.authorizeClient(ok, 'standAlone');
    const [token] = await auth.getClientAccessToken(ok);
    await auth.rotateRefreshToken(ok);
    const h = await r('HGETALL', `client:${ok}`);
    const o = {}; for (let i = 0; i < h.length; i += 2) o[h[i]] = h[i + 1];
    assert.equal(o.class, 'standAlone');
    assert.equal(o.accessToken, token);
    assert.ok(o.refreshToken);
    await auth.blockClient('cliente-recusado');
    assert.deepEqual(await r('SMEMBERS', 'clients:blocked'), ['cliente-recusado']);
    await auth.authorizeClient('cliente-associado', 'associated');
    await auth.authorizeClient('cliente-nao-local', 'nonLocal');
    // A record outside clients:authorized, written by hand.
    await r('HSET', 'client:legado', 'class', 'standAlone', 'refreshToken', 'rt');
    assert.equal(await auth.backfillAuthorizedClients(), 1);
    assert.deepEqual(await audit(), []);
    // A class outside the list: the function refuses it (C.4.1 has three).
    await assert.rejects(auth.authorizeClient('c-x', 'admin'), SCHEMA_REFUSAL);
    assert.equal(await r('SISMEMBER', 'clients:authorized', 'c-x'), 0);
});

test('tv3ws: adaptador da projecao dos registros da 2.0 (regrava, remove, limpa no boot)', async () => {
    const handle = '2b7f6c1e-4d3a-4f8b-9c2d-1e0f3a4b5c6d';
    const key = `remote-device:${handle}`;
    const record = { deviceClass: 'sensory-effect', supportedTypes: '["light"]', url: 'ws://localhost:40001', registeredBy: 'dispositivo-1' };
    await tv.writeRemoteDevice(handle, record);
    await tv.writeRemoteDevice(handle, { ...record, deviceClass: 'outra' });
    assert.equal(await r('HGET', key, 'deviceClass'), 'outra');
    assert.deepEqual(await audit(), []);
    await assert.rejects(tv.writeRemoteDevice(handle, { ...record, url: '' }), SCHEMA_REFUSAL);
    await tv.removeRemoteDevice(handle);
    assert.equal(await r('EXISTS', key), 0);
    await tv.writeRemoteDevice(handle, record);
    await tv.clearRemoteDevices();
    assert.equal(await r('EXISTS', key), 0, 'a partida limpa a projecao anterior');
    assert.deepEqual(await audit(), []);
});

test('tv3ws: projecao de verdade dos registros da 100.0 (regrava, remove, limpa no boot)', async () => {
    const projection = require(path.join(TV3WS, 'src', 'v100.0', 'modules', 'remote-device', 'projection.ts'));
    const Registry = require(path.join(TV3WS, 'src', 'v100.0', 'modules', 'remote-device', 'registry.ts')).default;
    const waitFor = async (condition) => {
        for (let i = 0; i < 200 && !(await condition()); i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.ok(await condition(), 'condicao nao alcancada a tempo');
    };
    await tv.writeRemoteDeviceV100('3c8a7d2f-5e4b-4a9c-8d1e-2f3a4b5c6d7e', {
        deviceId: '7c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f', deviceClass: 'antigo', supportedTypes: '[]',
        state: 'registered', paired: 'false', disconnectedAt: '0', registeredBy: 'dispositivo-1',
    });
    await projection.startProjection();
    assert.equal(await r('EXISTS', 'v100.0:remote-device:3c8a7d2f-5e4b-4a9c-8d1e-2f3a4b5c6d7e'), 0, 'a partida limpa a projecao anterior');

    const registry = new Registry('sensory-effect', ['light', 'wind'], 'dispositivo-1');
    const key = `v100.0:remote-device:${registry.handle}`;
    projection.projectRegistry(registry.handle, () => registry);
    await waitFor(async () => (await r('EXISTS', key)) === 1);
    assert.equal(await r('HGET', key, 'supportedTypes'), '["light","wind"]');
    assert.equal(await r('HGET', key, 'state'), 'registered');
    assert.deepEqual(await audit(), []);

    registry.update('outra', []);
    projection.projectRegistry(registry.handle, () => registry);
    await waitFor(async () => (await r('HGET', key, 'deviceClass')) === 'outra');
    projection.projectRegistry(registry.handle, () => undefined);
    await waitFor(async () => (await r('EXISTS', key)) === 0);
    await assert.rejects(tv.writeRemoteDeviceV100(registry.handle, { deviceClass: '' }), SCHEMA_REFUSAL);
    assert.deepEqual(await audit(), []);
});

test('AoP: gestor de perfis de verdade — formulario -> Tabela 7 no esquema; ultimo acesso; sexto recusado; remocao', async () => {
    await aop.sessionService({ serviceContextId: 'urn:tv30:service:users-test', serviceName: '', serviceId: '' });
    const bodies = [
        { nickname: 'Viewer 1' },
        // With the avatar chosen in the form.
        { nickname: 'é'.repeat(20), parentalControl: true, maxContentRating: 'L', audioLanguage: 'en', userInterfaceLanguage: 'pt-BR', avatar: AVATAR },
        { nickname: 'Libras', closedSigning: true, closedSigningSide: 'left', closedSigningWidth: '14' },
        { nickname: 'Legenda', closedCaptioning: true, closedCaptioningLanguage: 'es-419', audioDescription: true, dialogEnhancement: 'on', voiceGuidance: 1 },
        { nickname: 'Visivel', accessConsent: ['urn:tv30:service:webmedia', 'urn:tv30:service:uff'] },
    ];
    const ids = [];
    // The AoP generates the id with crypto.randomUUID(): version 4, variant of
    // RFC 9562.
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    for (const b of bodies) {
        const { user } = await profiles.createProfile(b);
        assert.match(user.id, UUID, 'id do perfil criado pelo AoP');
        ids.push(user.id);
    }
    assert.equal(new Set(ids).size, 5);
    assert.equal(await r('SCARD', 'users:index'), 5);
    assert.deepEqual(await audit(), [], 'perfis montados pelo AoP cumprem o esquema');
    // avatar = the name of the image chosen in the form; without an avatar
    // in the form, the field is absent.
    for (const [i, id] of ids.entries()) {
        const av = await r('HGET', `user:${id}`, 'avatar');
        assert.equal(av, bodies[i].avatar ?? null, `avatar do perfil ${i} (${bodies[i].nickname})`);
    }
    // A name outside the set: refused by the AoP before the write, and by the
    // function (invariant profile-avatar).
    await assert.rejects(profiles.createProfile({ nickname: 'Fora', avatar: 'red.svg' }), err => err instanceof profiles.ValidationError);
    await assert.rejects(aop.profileWrite('9d1e2f3a-4b5c-4d6e-8f70-81a2b3c4d5e6', [], {
        id: '9d1e2f3a-4b5c-4d6e-8f70-81a2b3c4d5e6', nickname: 'Direto', avatar: 'red.svg', parentalControl: 'false', closedCaptioning: 'false',
        closedSigning: 'false', audioDescription: 'false', dialogEnhancement: 'false', voiceGuidance: 'false',
    }), { message: /profile-avatar/ });
    assert.equal(await profiles.touchLastAccess(ids[1], 5), true);
    assert.equal(await profiles.touchLastAccess('desconhecido', 5), false);
    // A broadcaster attribute on the profile removed below.
    assert.equal(await tv.broadcasterAttributes(ids[0], 'urn:tv30:service:users-test', { color: 'blue' }), 1);
    await assert.rejects(tv.broadcasterAttributes(ids[0], 'urn:tv30:service:users-test', { nickname: 'x' }), SCHEMA_REFUSAL);
    // A valid UUID outside users:index (perfil-dependentes invariant) and an id
    // that is not a UUID.
    await assert.rejects(tv.broadcasterAttributes('9d1e2f3a-4b5c-4d6e-8f70-81a2b3c4d5e6', 'urn:s', { color: 'blue' }), { message: /profile-dependents/ });
    await assert.rejects(tv.broadcasterAttributes('user_1760000000000', 'urn:s', { color: 'blue' }), { message: /^TV30SCHEMA .*RFC 9562/ });
    // The nil UUID and a version outside 1 to 8 come back as TV30SCHEMA, with
    // the part that failed.
    await assert.rejects(tv.broadcasterAttributes('00000000-0000-0000-0000-000000000000', 'urn:s', { color: 'blue' }), { message: /^TV30SCHEMA .*nil UUID/ });
    await assert.rejects(tv.broadcasterAttributes('9d1e2f3a-4b5c-9d6e-8f70-81a2b3c4d5e6', 'urn:s', { color: 'blue' }), { message: /^TV30SCHEMA .*UUID version must be 1 to 8/ });
    // Sixth profile: the write function refuses it by the limit of the schema,
    // and the AoP answers the message of the screen; no eviction.
    await assert.rejects(profiles.createProfile({ nickname: 'Sexto' }),
        err => err instanceof profiles.ValidationError && err.message === 'O limite de 5 perfis foi atingido. O perfil não foi criado.');
    const newId = 'c3167a18-5dc5-4a6e-9b1d-3f2a7c5e8d10';
    await assert.rejects(aop.profileWrite(newId, [], {
        id: newId, nickname: 'Direto', parentalControl: 'false', closedCaptioning: 'false', closedSigning: 'false',
        audioDescription: 'false', dialogEnhancement: 'false', voiceGuidance: 'false',
    }), err => aop.profileLimitOf(err) === 5);
    assert.equal(await r('SCARD', 'users:index'), 5);
    assert.equal(await r('HGET', `user:${ids[0]}:broadcaster-attrs:urn:tv30:service:users-test`, 'color'), 'blue');
    // Removal by the manager takes visibility and broadcaster attributes in
    // the same function (tv30_profile_remove); the image of the set stays.
    await profiles.removeProfile(ids[0]);
    await profiles.removeProfile(ids[1]);
    assert.deepEqual(await r('KEYS', `user:${ids[0]}*`), [], 'a remocao leva visibilidade e atributos de emissora juntos');
    assert.equal(await r('SISMEMBER', 'users:index', ids[0]), 0);
    assert.equal(await r('SISMEMBER', 'users:index', ids[1]), 0);
    assert.equal(await r('EXISTS', `avatar:${AVATAR}`), 1, 'a imagem do conjunto fica');
    assert.deepEqual(await audit(), []);
    // With three, the fourth fits again.
    const { user } = await profiles.createProfile({ nickname: 'Depois' });
    assert.equal(await r('SCARD', 'users:index'), 4);
    assert.equal(await r('SISMEMBER', 'users:index', user.id), 1);
    assert.deepEqual(await audit(), []);
});

test('AoP: perfil padrao na base sem perfil cumpre o esquema; o unico perfil nao e removido', async () => {
    for (const id of await r('SMEMBERS', 'users:index')) {
        await profiles.removeProfile(id).catch(() => aop.profileRemove(id));
    }
    assert.equal(await r('SCARD', 'users:index'), 0);
    const p = await profiles.ensureDefaultProfile();
    assert.ok(p, 'perfil padrao criado');
    assert.deepEqual(await r('SMEMBERS', 'users:index'), [p.id]);
    assert.equal(await r('HGET', `user:${p.id}`, 'nickname'), 'Viewer 1');
    assert.equal(await r('EXISTS', `user:${p.id}:consent`), 0, 'sem visibilidade');
    assert.deepEqual(await audit(), [], 'o perfil padrao cumpre o esquema');
    assert.equal(await profiles.ensureDefaultProfile(), null);
    await assert.rejects(profiles.removeProfile(p.id), err => err instanceof profiles.ValidationError);
    assert.equal(await r('SISMEMBER', 'users:index', p.id), 1);
});

test('AoP: aop-application-catalog de verdade — marco de varredura -> services:announced pela funcao, a lista em aop/services; conjunto da versao anterior substituido; recusa', async () => {
    const lls = require(path.join(AOP, 'src', 'modules', 'transport-layer-metadata-lls'));
    const catalog = require(path.join(AOP, 'src', 'modules', 'application-catalog', 'catalog'));
    // The set of the previous schema version.
    await r('SADD', 'services:announced', 'urn:tv30:service:da-versao-anterior');
    const published = [];
    catalog.start((t, m) => published.push([t, m]));
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
    const W = 'urn:tv30:service:webmedia';
    const U = 'urn:tv30:service:uff';
    const X = 'Ação Ü!';
    const svc = (serviceId, g, minor, main = true) => ({ serviceId, globalServiceId: g, serviceCategory: 30, majorChannelNo: 10,
        minorChannelNo: minor, mainAvOverTheAir: main, receptionQuality: 80 });
    const bam = (g, n) => ({ globalServiceId: g, appVersion: 1, appName: n, appIcon: svg, bannerIcon: svg, backgroundColor: '#000000', foregroundColor: '#ffffff' });
    const scanMark = (...rf) => JSON.stringify({ completedAt: '2026-01-01T00:00:00Z', rfChannels: rf });
    lls.receive(JSON.stringify({ bsid: [10], bandwidth: 6, Service: [svc(1, W, 1), svc(2, U, 2), svc(3, X, 3, false)] }), 'tlm/lls/10/slt');
    lls.receive(JSON.stringify({ groupingType: 'noGrouping', BAM: [bam(W, 'WebMedia'), bam(U, 'UFF'), bam(X, 'X')] }), 'tlm/lls/10/bamt');
    await catalog.receiveScan(scanMark(10));
    assert.equal(await r('TYPE', 'services:announced'), 'hash');
    assert.deepEqual((await r('HKEYS', 'services:announced')).sort(), [W, U, X].sort());
    assert.deepEqual(published.at(-1), ['aop/services', JSON.stringify([W, U, X].map(serviceContextId => ({ serviceContextId })))]);
    assert.equal((await catalog.service(U)).serviceId, 2);
    assert.deepEqual((await catalog.items()).map(i => i.gsid), [W, U, X]);
    assert.deepEqual(await audit(), []);
    // Withdrawn from the detected channel: leaves.
    lls.receive(JSON.stringify({ bsid: [10], bandwidth: 6, Service: [svc(2, U, 2), svc(3, X, 3, false)] }), 'tlm/lls/10/slt');
    await catalog.receiveScan(scanMark(10));
    assert.deepEqual((await r('HKEYS', 'services:announced')).sort(), [U, X].sort());
    // A BAM outside the schema of the record: the function refuses it and
    // the previous catalog stays.
    const errorOrig = console.error;
    console.error = () => undefined;
    try {
        lls.receive(JSON.stringify({ BAM: [bam(U, 'x'.repeat(21)), bam(X, 'X')] }), 'tlm/lls/10/bamt');
        await catalog.receiveScan(scanMark(10));
    } finally {
        console.error = errorOrig;
    }
    assert.deepEqual((await r('HKEYS', 'services:announced')).sort(), [U, X].sort());
    assert.equal(JSON.parse(await r('HGET', 'services:announced', U)).bam.appName, 'UFF');
    lls.receive('', 'tlm/lls/10/slt');
    lls.receive('', 'tlm/lls/10/bamt');
    await r('DEL', 'services:announced');
    assert.deepEqual(await audit(), []);
});

function audit() {
    return r('FCALL_RO', 'tv30_audit', 0);
}
