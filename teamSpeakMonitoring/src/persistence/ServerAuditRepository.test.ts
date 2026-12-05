import test from "node:test";
import assert from "node:assert/strict";
import {createPool, type Pool} from "mariadb";
import {dbConfig} from "../properties.js";
import {insertMonitoredServerFixture, migrateTestDatabase, truncateTestDatabase} from "../test/databaseTestUtils.js";
import {ServerAuditRepository} from "./ServerAuditRepository.js";
import {ServerRepository} from "./ServerRepository.js";
import type {AuditState} from "../servers/ServerAudit.js";

//Обход каталога (итерация 28): ячейка состояния на сервер и выборка всего каталога.

let pool: Pool;
let audit: ServerAuditRepository;
let servers: ServerRepository;

test.before(async () => {
    pool = createPool(dbConfig);
    audit = new ServerAuditRepository(pool);
    servers = new ServerRepository(pool);

    await migrateTestDatabase();
});

test.beforeEach(async () => {
    await truncateTestDatabase(pool);
});

test.after(async () => {
    await pool.end();
});

const A2S = {type: "a2s", host: "127.0.0.1", port: 17771, timeout: 5000} as const;

function state(serverId: number, overrides: Partial<AuditState> = {}): AuditState {
    return {
        serverId,
        fingerprint: "f1",
        checkedAt: new Date("2026-12-05T10:00:00.123Z"),
        failingSince: new Date("2026-12-05T08:00:00.000Z"),
        failedChecks: 3,
        lastOkAt: new Date("2026-12-05T07:00:00.000Z"),
        alertedAt: undefined,
        reportedName: "[RU] #2",
        ...overrides,
    };
}

test("состояние перезаписывается целиком, в том числе на пустые значения", async () => {
    const id = await insertMonitoredServerFixture(pool, {name: "#2", gameAddress: "127.0.0.1:2002", sources: [{query: A2S}]});

    await audit.saveState(state(id, {alertedAt: new Date("2026-12-05T10:00:00.000Z")}));
    assert.deepEqual(await audit.loadStates(), [state(id, {alertedAt: new Date("2026-12-05T10:00:00.000Z")})]);

    const answered = state(id, {failingSince: undefined, failedChecks: 0, alertedAt: undefined, fingerprint: "f2"});

    await audit.saveState(answered);
    assert.deepEqual(await audit.loadStates(), [answered]);
});

test("удалённый сервер: запись не падает, строка уходит каскадом", async () => {
    const id = await insertMonitoredServerFixture(pool, {name: "#2", gameAddress: "127.0.0.1:2002", sources: [{query: A2S}]});

    await audit.saveState(state(id));
    await audit.saveState(state(id + 1000));
    await pool.query("DELETE FROM monitored_servers WHERE id = ?", [id]);

    assert.deepEqual(await audit.loadStates(), []);
});

test("каталог для обхода: включённые с включённым источником, подписка не нужна", async () => {
    const unsubscribed = await insertMonitoredServerFixture(pool, {name: "без подписчиков", gameAddress: "127.0.0.1:2001", sources: [{query: A2S}]});

    await insertMonitoredServerFixture(pool, {name: "выключен", gameAddress: "127.0.0.1:2002", enabled: false, sources: [{query: A2S}]});
    await insertMonitoredServerFixture(pool, {name: "источник выключен", gameAddress: "127.0.0.1:2003", sources: [{query: A2S, enabled: false}]});

    const found = await servers.findCatalogStored();

    assert.deepEqual(found.map(server => server.id), [unsubscribed]);
    assert.equal(found[0]?.sources.length, 1);
});
