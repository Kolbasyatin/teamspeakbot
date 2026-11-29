import test from "node:test";
import assert from "node:assert/strict";
import type {Logger} from "pino";
import {NetworkWatch, type NetworkLostEvent, type NetworkRestoredEvent, type ReachabilityCheck} from "./NetworkWatch.js";

const silentLogger = {debug: () => {}, info: () => {}, warn: () => {}, error: () => {}} as unknown as Logger;

function check(reachable: boolean): ReachabilityCheck & {calls: number; reachable: boolean} {
    return {
        target: "catalog",
        calls: 0,
        reachable,
        async isReachable(): Promise<boolean> {
            this.calls += 1;
            return this.reachable;
        },
    };
}

function watch(probe: ReachabilityCheck | undefined, clock: {now: number}, checkCacheMs = 10_000) {
    const network = new NetworkWatch(probe, {checkCacheMs}, silentLogger, () => clock.now);
    const lost: NetworkLostEvent[] = [];
    const restored: NetworkRestoredEvent[] = [];
    network.on("lost", event => lost.push(event));
    network.on("restored", event => restored.push(event));

    return {network, lost, restored};
}

test("другой хост ответил после начала молчания — связь есть, контрольная точка не нужна", async () => {
    const clock = {now: 1_000};
    const probe = check(false);
    const {network} = watch(probe, clock);

    clock.now = 2_000;
    network.recordSuccess("10.0.0.2");

    assert.equal(await network.isOurNetworkUp("10.0.0.1", 1_500, "не ответил"), true);
    assert.equal(probe.calls, 0);
});

test("ответ того же хоста свидетелем не считается: машина могла лечь целиком", async () => {
    const clock = {now: 2_000};
    const probe = check(false);
    const {network} = watch(probe, clock);

    network.recordSuccess("10.0.0.1");

    assert.equal(await network.isOurNetworkUp("10.0.0.1", 1_500, "не ответил"), false);
    assert.equal(probe.calls, 1);
});

test("ответ до начала молчания свидетелем не считается — спрашиваем контрольную точку", async () => {
    const clock = {now: 1_000};
    const probe = check(true);
    const {network} = watch(probe, clock);

    network.recordSuccess("10.0.0.2");
    clock.now = 5_000;

    assert.equal(await network.isOurNetworkUp("10.0.0.1", 2_000, "не ответил"), true);
    assert.equal(probe.calls, 1);
});

test("никто не ответил и контрольная точка молчит — связи нет, lost один раз", async () => {
    const clock = {now: 1_000};
    const {network, lost} = watch(check(false), clock, 0);

    assert.equal(await network.isOurNetworkUp("10.0.0.1", 0, "ENETUNREACH"), false);
    assert.equal(await network.isOurNetworkUp("10.0.0.3", 0, "не ответил"), false);

    assert.equal(network.isDown(), true);
    assert.equal(lost.length, 1);
    assert.match(lost[0]!.reason, /catalog недоступен/);
    assert.match(lost[0]!.reason, /ENETUNREACH/);
});

test("ответ контрольной точки кэшируется, и одновременные вопросы делят один запрос", async () => {
    const clock = {now: 1_000};
    const probe = check(false);
    const {network} = watch(probe, clock);

    await Promise.all([
        network.isOurNetworkUp("a", 0, "x"),
        network.isOurNetworkUp("b", 0, "x"),
        network.isOurNetworkUp("c", 0, "x"),
    ]);
    clock.now = 5_000;
    await network.isOurNetworkUp("d", 0, "x");
    assert.equal(probe.calls, 1, "в пределах кэша — один запрос");

    clock.now = 12_000;
    await network.isOurNetworkUp("d", 0, "x");
    assert.equal(probe.calls, 2, "кэш истёк — спрашиваем снова");
});

test("первый же ответ любого хоста возвращает связь: restored с моментом потери", async () => {
    const clock = {now: 1_000};
    const probe = check(false);
    const {network, restored} = watch(probe, clock);

    await network.isOurNetworkUp("10.0.0.1", 0, "x");
    clock.now = 61_000;
    network.recordSuccess("10.0.0.1");

    assert.equal(network.isDown(), false);
    assert.equal(restored.length, 1);
    assert.equal(restored[0]!.lostAt.getTime(), 1_000);
    assert.equal(restored[0]!.at.getTime(), 61_000);

    //Кэш «недоступно» сброшен вместе с потерей: следующая проверка идёт заново.
    probe.reachable = true;
    assert.equal(await network.isOurNetworkUp("10.0.0.1", 61_000, "x"), true);
    assert.equal(probe.calls, 2);
});

test("контрольная точка вернулась — тоже restored", async () => {
    const clock = {now: 1_000};
    const probe = check(false);
    const {network, restored} = watch(probe, clock, 0);

    await network.isOurNetworkUp("a", 0, "x");
    probe.reachable = true;
    await network.isOurNetworkUp("a", 0, "x");

    assert.equal(restored.length, 1);
});

test("упавшая проверка — то же, что недоступность", async () => {
    const clock = {now: 1_000};
    const {network} = watch({target: "t", isReachable: async () => { throw new Error("boom"); }}, clock);

    assert.equal(await network.isOurNetworkUp("a", 0, "x"), false);
});

test("без контрольной точки и без свидетелей неудача засчитывается серверу, как раньше", async () => {
    const {network, lost} = watch(undefined, {now: 1_000});

    assert.equal(await network.isOurNetworkUp("a", 0, "x"), true);
    assert.equal(lost.length, 0);
});
