import test from "node:test";
import assert from "node:assert/strict";
import {RoundFinishWatcher, type DowntimeWatch, type RoundFinishPublisher} from "./RoundFinishWatcher.js";
import {InMemoryPlayerHistory} from "./PlayerHistory.js";
import type {NotificationEvent} from "../notifications/events.js";
import {snapshotFixture} from "../test/serverFixtures.js";
import type {ServerStatus} from "../monitoring/ServerProbe.js";

const OPTIONS = {windowMs: 60_000, drop: 0.25, minBase: 20, emptyPlayers: 2, silenceWatchMs: 60_000};
const TICK_MS = 5_000;

interface Recorder extends RoundFinishPublisher, DowntimeWatch {
    events: NotificationEvent[];
    watches: {serverId: number; durationMs: number | undefined}[];
}

function createRecorder(): Recorder {
    return {
        events: [],
        watches: [],
        notify(event: NotificationEvent): Promise<void> {
            this.events.push(event);
            return Promise.resolve();
        },
        watchClosely(serverId: number, durationMs?: number): void {
            this.watches.push({serverId, durationMs});
        },
    };
}

//Шаг ленты опросов: число — сервер ответил, столько игроков; undefined — offline;
//FAIL — главный источник не ответил, но порог offline не набран: probe ещё online
//и показывает прошлые данные, failedChecks растёт.
const FAIL = "fail" as const;
type Step = number | undefined | typeof FAIL;

//Прогон ряда значений через наблюдателя с шагом в один опрос.
async function feed(
    values: readonly Step[],
    status: (value: number | undefined) => ServerStatus = value => (value === undefined ? "offline" : "online"),
): Promise<Recorder> {
    const recorder = createRecorder();
    let at = 1_000_000;
    let lastPlayers: number | undefined;
    let failedChecks = 0;
    const watcher = new RoundFinishWatcher(
        new InMemoryPlayerHistory(OPTIONS.windowMs),
        recorder,
        OPTIONS,
        () => at,
        recorder,
    );

    for (const value of values) {
        const failing = value === FAIL;
        failedChecks = failing ? failedChecks + 1 : 0;
        const players = failing ? lastPlayers : value;

        if (!failing && value !== undefined) {
            lastPlayers = value;
        }

        await watcher.notify({
            type: "serverStateUpdated",
            snapshots: [snapshotFixture({
                id: 1,
                status: failing ? "online" : status(value),
                failedChecks,
                ...(players === undefined ? {} : {players, maxPlayers: 128}),
            })],
        });
        at += TICK_MS;
    }

    return recorder;
}

function reasons(recorder: Recorder): string[] {
    return recorder.events.map(event => (event.type === "roundFinish" ? event.reason : event.type));
}

//Плато перед спадом. Шестнадцати замеров хватает, чтобы заполнить минутное окно.
const PLATEAU = Array.from({length: 16}, () => 125);

test("настоящий спад из прод-логов ловится", async () => {
    //Ряд взят из tsbot.log, эпизод 11:03:49 — типичная форма: плато, потом обвал за несколько замеров.
    const recorder = await feed([...PLATEAU, 127, 117, 92, 80, 70, 68, 63]);

    assert.equal(recorder.events.length, 1);
    assert.equal(recorder.events[0]?.type, "roundFinish");
});

test("сигнал уходит один раз на эпизод, а не на каждый замер спада", async () => {
    //Спад длится полминуты; без этого пришло бы сообщений по числу замеров.
    const recorder = await feed([...PLATEAU, 127, 117, 92, 80, 70, 68, 63, 60, 57, 54]);

    assert.equal(recorder.events.length, 1);
});

test("в сигнале видно, с чего упали", async () => {
    const recorder = await feed([...PLATEAU, 127, 117, 92]);
    const event = recorder.events[0];

    assert.equal(event?.type === "roundFinish" && event.playersBefore, 127);
});

test("пологий отток вечером не считается концом раунда", async () => {
    //Люди расходятся сами: за минуту теряется меньше четверти.
    const recorder = await feed([...PLATEAU, 124, 122, 120, 118, 116, 114, 112]);

    assert.deepEqual(recorder.events, []);
});

test("спад с малого числа игроков не считается", async () => {
    //4 → 1 это не конец раунда, а два человека вышли.
    const recorder = await feed([...Array.from({length: 16}, () => 6), 4, 1]);

    assert.deepEqual(recorder.events, []);
});

test("сервер не ответил — замера нет, обвала нет", async () => {
    //«Неизвестно» это не ноль: иначе любой пропуск опроса выглядел бы как конец раунда.
    const recorder = await feed(
        [...PLATEAU, undefined, undefined, 125],
        value => (value === undefined ? "unknown" : "online"),
    );

    assert.deepEqual(recorder.events, []);
});

test("после перезапуска возврат сервера с нуля не считается обвалом", async () => {
    //Главный источник ложных срабатываний в разборе логов: окно ещё помнило доперезапускные
    //значения, и наполняющийся сервер выглядел как рухнувший. Сам перезапуск полного сервера —
    //конец раунда (итерация 26), но сигнал один, а не на каждый шаг наполнения.
    const recorder = await feed([...PLATEAU, undefined, 0, 1, 14, 30, 43, 54, 66]);

    assert.deepEqual(reasons(recorder), ["restart"]);
});

test("обнуление без ухода в offline тоже считается перезапуском", async () => {
    //Три случая из 22 в логах: A2S отвечает, а счётчик обнулился — сервер перезапустил раунд,
    //всех кикнув. По статусу этого не видно, но это конец раунда.
    const recorder = await feed([...PLATEAU, 0, 1, 14, 30, 43, 54, 66], () => "online");

    assert.deepEqual(reasons(recorder), ["restart"]);
});

test("следующий раунд снова даёт сигнал", async () => {
    //Эпизод закрывается возвратом к базе; иначе сигнал был бы ровно один за всё время работы.
    const recorder = await feed([
        ...PLATEAU, 127, 117, 92, 70,
        //перезапуск и наполнение
        undefined, 0, 20, 60, 100, 124, 126, 125, 125, 125, 125, 125, 125, 125, 125, 125, 125, 125,
        //следующий конец раунда
        126, 118, 88, 70,
    ]);

    assert.equal(recorder.events.length, 2);
});

//Итерация 26. Ряды — из лога arma-telegram за 29.11 (1.9.0.42): игроки досиживают до перезапуска.

test("18:22: полный сервер, обрыв A2S, offline — сигнал «перезапуск» с базой до обрыва", async () => {
    const recorder = await feed([...PLATEAU, 112, FAIL, FAIL, undefined, undefined, 0, 4, 15, 26]);
    const event = recorder.events[0];

    assert.deepEqual(reasons(recorder), ["restart"]);
    assert.equal(event?.type === "roundFinish" && event.playersBefore, 125);
});

test("первая неудача на полном сервере просит частый опрос — один раз на серию", async () => {
    const recorder = await feed([...PLATEAU, FAIL, FAIL, FAIL]);

    assert.deepEqual(recorder.watches, [{serverId: 1, durationMs: OPTIONS.silenceWatchMs}]);
    assert.deepEqual(recorder.events, [], "до подтверждения перезапуска подписчикам ничего");
});

test("17:05: обрыв 22 с без offline и возврат пустым — тоже перезапуск", async () => {
    const recorder = await feed([...PLATEAU, 128, FAIL, FAIL, FAIL, 0, 0, 3, 16, 38]);

    assert.deepEqual(reasons(recorder), ["restart"]);
});

test("потерянная датаграмма: одна неудача и снова полный — сигнала нет", async () => {
    const recorder = await feed([...PLATEAU, FAIL, 125, 125, 126, FAIL, 124]);

    assert.deepEqual(recorder.events, []);
    assert.equal(recorder.watches.length, 2, "каждая новая серия неудач — свой частый опрос");
});

test("неудача на почти пустом сервере частого опроса не просит и перезапуском не считается", async () => {
    const recorder = await feed([...Array.from({length: 16}, () => 6), FAIL, FAIL, undefined, 0]);

    assert.deepEqual(recorder.watches, []);
    assert.deepEqual(recorder.events, []);
});

test("спад, а потом перезапуск — один сигнал на эпизод, и частый опрос со спада", async () => {
    const recorder = await feed([...PLATEAU, 127, 117, 92, FAIL, undefined, 0, 20]);

    assert.deepEqual(reasons(recorder), ["drop"]);
    assert.deepEqual(recorder.watches[0], {serverId: 1, durationMs: undefined}, "после спада — обычный срок режима");
});
