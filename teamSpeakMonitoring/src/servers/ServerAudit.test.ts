import test from "node:test";
import assert from "node:assert/strict";
import type {ServerMonitorConfig} from "../monitoring/MonitoredServer.js";
import type {ServerPollResult} from "../monitoring/ServerQuery.js";
import {serverConfigFixture} from "../test/serverFixtures.js";
import {silentLogger} from "../test/silentLogger.js";
import {
    advanceAuditState,
    buildAuditReport,
    ServerAudit,
    sourcesFingerprint,
    type AuditAlert,
    type AuditState,
    type ServerAuditStore,
} from "./ServerAudit.js";

const HOUR = 3_600_000;
const OPTIONS = {alertAfterMs: 2 * HOUR, staleAfterMs: 3 * HOUR};
const DEAD: ServerPollResult = {alive: false, info: {}};
const alive = (serverName?: string): ServerPollResult => ({alive: true, info: serverName ? {serverName} : {}});
const at = (hours: number): Date => new Date(Date.UTC(2026, 11, 5, 10) + hours * HOUR);

//Цепочка проверок одного сервера: состояние каждой — вход следующей.
function walk(config: ServerMonitorConfig, steps: [number, ServerPollResult][], start?: AuditState): {state: AuditState | undefined; alerts: AuditAlert[]} {
    let state = start;
    const alerts: AuditAlert[] = [];

    for (const [hours, result] of steps) {
        const next = advanceAuditState(state, config, result, at(hours), OPTIONS);

        state = next.state;
        alerts.push(...next.alerts);
    }

    return {state, alerts};
}

test("тревога — когда сервер молчит не меньше alertAfterMs, и только одна на эпизод", () => {
    const config = serverConfigFixture({id: 2});
    const {state, alerts} = walk(config, [[0, alive()], [1, DEAD], [2, DEAD], [3, DEAD], [4, DEAD]]);

    assert.deepEqual(alerts.map(alert => alert.kind), ["silent"]);
    assert.equal(state?.failedChecks, 4);
    assert.deepEqual(state?.failingSince, at(1));
    assert.deepEqual(state?.lastOkAt, at(0));
    //Сказали на проверке, где молчание достигло двух часов: начало в 1 ч, тревога в 3 ч.
    assert.deepEqual(state?.alertedAt, at(3));
});

test("частые проверки тревогу не приближают: решает время, а не счёт", () => {
    const config = serverConfigFixture({id: 2});
    const {alerts} = walk(config, [[0, DEAD], [0.1, DEAD], [0.2, DEAD], [0.3, DEAD], [1.9, DEAD]]);

    assert.deepEqual(alerts, []);
});

test("одна неудача — не тревога, даже при маленьком пороге", () => {
    const config = serverConfigFixture({id: 2});
    const next = advanceAuditState(undefined, config, DEAD, at(0), {...OPTIONS, alertAfterMs: 0});

    assert.deepEqual(next.alerts, []);
});

test("ответил после тревоги — «снова отвечает»; без тревоги — молча", () => {
    const config = serverConfigFixture({id: 2});

    assert.deepEqual(walk(config, [[0, DEAD], [1, DEAD], [2, DEAD], [3, alive()]]).alerts.map(alert => alert.kind), ["silent", "answering"]);
    assert.deepEqual(walk(config, [[0, DEAD], [1, alive()]]).alerts, []);

    const {state} = walk(config, [[0, DEAD], [1, DEAD], [2, DEAD], [3, alive()]]);

    assert.equal(state?.failingSince, undefined);
    assert.equal(state?.alertedAt, undefined);
    assert.equal(state?.failedChecks, 0);
});

test("сервер назвался иначе — сообщение; после правки источников — нет", () => {
    const config = serverConfigFixture({id: 2});
    const renamed = walk(config, [[0, alive("[RU] #2 NATO vs RU")], [1, alive("Чужой сервер")]]);

    assert.deepEqual(renamed.alerts, [{
        kind: "renamed",
        server: {id: 2, name: "Server 2", gameAddress: "127.0.0.1:2001"},
        from: "[RU] #2 NATO vs RU",
        to: "Чужой сервер",
    }]);

    const moved = serverConfigFixture({id: 2, query: {type: "a2s", host: "195.18.27.179", port: 2005, timeout: 5000}});
    const afterEdit = advanceAuditState(renamed.state, moved, alive("RUBEZH"), at(2), OPTIONS);

    assert.deepEqual(afterEdit.alerts, []);
    assert.equal(afterEdit.state.reportedName, "RUBEZH");
});

test("правка источников начинает отсчёт заново: старое молчание к новому адресу не относится", () => {
    const old = serverConfigFixture({id: 2, query: {type: "a2s", host: "37.48.253.91", port: 17772, timeout: 5000}});
    const fixed = serverConfigFixture({id: 2, query: {type: "a2s", host: "37.48.253.41", port: 17772, timeout: 5000}});
    const {state} = walk(old, [[0, alive()], [1, DEAD], [2, DEAD], [3, DEAD]]);
    const next = advanceAuditState(state, fixed, DEAD, at(4), OPTIONS);

    assert.notEqual(sourcesFingerprint(old), sourcesFingerprint(fixed));
    assert.deepEqual(next.alerts, []);
    assert.deepEqual(next.state.failingSince, at(4));
    assert.equal(next.state.failedChecks, 1);
    assert.equal(next.state.alertedAt, undefined);
    //Когда сервер отвечал — факт про сервер, он переживает правку.
    assert.deepEqual(next.state.lastOkAt, at(0));
});

test("отчёт: только текущий каталог и только проверки с текущими источниками", () => {
    const silent = serverConfigFixture({id: 1, name: "давно молчит"});
    const recent = serverConfigFixture({id: 2, name: "недавно молчит"});
    const ok = serverConfigFixture({id: 3});
    const edited = serverConfigFixture({id: 4, query: {type: "a2s", host: "10.0.0.1", port: 1, timeout: 5000}});
    const states = new Map<number, AuditState>([
        [1, walk(silent, [[0, DEAD], [1, DEAD]]).state!],
        [2, walk(recent, [[1, DEAD]]).state!],
        [3, walk(ok, [[1, alive()]]).state!],
        //Проверка со старыми источниками — к серверу как он есть сейчас не относится.
        [4, walk(serverConfigFixture({id: 4}), [[1, DEAD]]).state!],
        //Сервер удалён или выключен — в каталоге его нет, в отчёте тоже.
        [5, walk(serverConfigFixture({id: 5}), [[1, DEAD]]).state!],
    ]);
    const report = buildAuditReport([recent, silent, ok, edited], states, at(1.5), 3 * HOUR, false);

    assert.deepEqual(report.failing.map(item => item.server.id), [1, 2]);
    assert.equal(report.total, 4);
    assert.equal(report.unchecked, 1);
    assert.deepEqual(report.lastCheckedAt, at(1));
});

test("отчёт: давняя проверка не учитывается — сервер долго не обходили", () => {
    const config = serverConfigFixture({id: 1});
    const states = new Map([[1, walk(config, [[0, DEAD]]).state!]]);
    const report = buildAuditReport([config], states, at(4), 3 * HOUR, false);

    assert.deepEqual(report.failing, []);
    assert.equal(report.unchecked, 1);
});

class MemoryStore implements ServerAuditStore {
    public readonly states = new Map<number, AuditState>();

    public async loadStates(): Promise<AuditState[]> {
        return [...this.states.values()];
    }

    public async saveState(state: AuditState): Promise<void> {
        this.states.set(state.serverId, state);
    }
}

function audit(
    targets: ServerMonitorConfig[],
    answers: Map<number, ServerPollResult>,
    options: {networkUp?: boolean; clock?: {now: number}} = {},
): {audit: ServerAudit; store: MemoryStore; checked: number[]; alerts: AuditAlert[]} {
    const store = new MemoryStore();
    const checked: number[] = [];
    const alerts: AuditAlert[] = [];
    const clock = options.clock ?? {now: at(0).getTime()};

    return {
        audit: new ServerAudit(
            {findAuditTargets: async () => targets},
            store,
            {
                check: async config => {
                    checked.push(config.id);

                    return answers.get(config.id) ?? DEAD;
                },
            },
            {isOurNetworkUp: async () => options.networkUp ?? true},
            sent => alerts.push(...sent),
            {intervalMs: HOUR, alertAfterMs: 2 * HOUR},
            silentLogger,
            () => clock.now,
        ),
        store,
        checked,
        alerts,
    };
}

test("обход: сохраняет результат каждого сервера и отдаёт тревоги", async () => {
    const clock = {now: at(0).getTime()};
    const servers = [serverConfigFixture({id: 1}), serverConfigFixture({id: 2})];
    const {audit: sweep, store, alerts} = audit(servers, new Map([[1, alive()]]), {clock});

    for (const hours of [0, 1, 2]) {
        clock.now = at(hours).getTime();
        await sweep.run();
    }

    assert.equal(store.states.get(1)?.failingSince, undefined);
    assert.equal(store.states.get(2)?.failedChecks, 3);
    assert.deepEqual(alerts.map(alert => [alert.kind, alert.server.id]), [["silent", 2]]);

    const report = await sweep.report();

    assert.deepEqual(report.failing.map(item => item.server.id), [2]);
    assert.equal(report.networkDown, false);
});

test("обход: проверенные меньше полуинтервала назад пропускаются, по кнопке — нет", async () => {
    const clock = {now: at(0).getTime()};
    const {audit: sweep, checked} = audit([serverConfigFixture({id: 1})], new Map([[1, alive()]]), {clock});

    await sweep.run();
    clock.now = at(0.25).getTime();
    await sweep.run();
    assert.deepEqual(checked, [1]);

    await sweep.run(true);
    assert.deepEqual(checked, [1, 1]);
});

test("обход: не ответил никто и связи у нас нет — обход не засчитывается", async () => {
    const {audit: sweep, store, alerts} = audit(
        [serverConfigFixture({id: 1}), serverConfigFixture({id: 2})],
        new Map(),
        {networkUp: false},
    );

    await sweep.run();

    assert.equal(store.states.size, 0);
    assert.deepEqual(alerts, []);
    assert.equal((await sweep.report()).networkDown, true);
});

test("обход: два вызова сразу — один обход", async () => {
    const {audit: sweep, checked} = audit([serverConfigFixture({id: 1})], new Map([[1, alive()]]));

    await Promise.all([sweep.run(true), sweep.run(true)]);

    assert.deepEqual(checked, [1]);
});
