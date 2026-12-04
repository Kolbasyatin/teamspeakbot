import type {NotificationEvent, NotificationEventOf, Notifier} from "../notifications/events.js";
import type {ServerProbeSnapshot} from "../monitoring/ServerProbe.js";
import type {PlayerHistory} from "./PlayerHistory.js";
import {detectRoundFinish, isEpisodeOver, type RoundFinishRule} from "./detectRoundFinish.js";

//Куда публикуем. Ровно сигнатура NotificationDispatcher.notify, но без зависимости от него —
//как StatePublisher у StateSync.
export interface RoundFinishPublisher {
    notify(event: NotificationEvent): Promise<void>;
}

//Кого просить опрашивать сервер часто: скоро ожидается его простой. Реализует ServerMonitor;
//наблюдатель не знает, что такое опрос, монитор — что такое раунд.
export interface DowntimeWatch {
    watchClosely(serverId: number, durationMs?: number, reason?: string): void;
}

export interface RoundFinishOptions extends RoundFinishRule {
    windowMs: number;
    emptyPlayers: number;
    silenceWatchMs: number;
    restartMaxDowntimeMs: number;
}

//Наблюдатель за концом раунда: обычный потребитель события «серверы опрошены».
//
//Дополнительного опроса не делает — берёт игроков из того же события, что и табло TeamSpeak.
//Про Telegram, подписки и текст не знает ничего: его дело — заметить и сказать «похоже, вот это».
//Публикация события потребителем не нова, так же устроен StateSync.
//
//Конец раунда — подтверждённый перезапуск полного сервера: он вернулся пустым (после offline
//или без него). Сам offline перезапуском не считается (итерация 27): 01.12 в 14:24–14:27 сервер
//трижды замолкал на несколько секунд под нагрузкой, уходил в offline и возвращался с теми же
//120+ игроками — три ложных «раунд закончен» за три минуты при одной сессии в каталоге Bohemia.
//С 1.9.0.42 выход с экрана итогов требует подтверждения, игроки досиживают до перезапуска
//(итерация 26, замер по armaplayers: до патча до конца не досиживали 13–35 %, после — 0–6 %).
//Сигнал — один на перезапуск, и только этот: подписчик видит одинаковое сообщение каждый раз.
//
//Что лишь готовит его — просьба к монитору опрашивать часто, чтобы короткий перезапуск не проглотить:
//  — первая неудача A2S на полном сервере (перезапуск начался?);
//  — спад игроков (detectRoundFinish). До 1.9.0.42 он опережал перезапуск на ~100 с и сам был
//    сигналом «похоже, заканчивается»; теперь, если он есть, — на секунды, и такое сообщение
//    приходило вместе с «упал», уже устаревшим. С итерации 27 спад сообщения не даёт.
//
//В ServerProbe этого нет намеренно: мониторинг не должен знать, что такое раунд.
export class RoundFinishWatcher implements Notifier<"serverStateUpdated"> {
    //Спад уже замечен: частый опрос просим один раз на эпизод, а не на каждом замере — спад
    //длится полминуты.
    private readonly dropping = new Set<number>();
    //Сервер в offline: с какого момента и сколько игроков было перед этим. Решение — когда вернётся:
    //пустым — перезапуск, полным — просто замолкал.
    private readonly down = new Map<number, {since: number; before: number}>();
    //Сервер замолчал, будучи полным: сколько игроков было до обрыва. Нужно, чтобы назвать «было N»
    //и не просить частый опрос на каждой неудаче серии.
    private readonly silentSince = new Map<number, number>();

    constructor(
        private readonly history: PlayerHistory,
        private readonly publisher: RoundFinishPublisher,
        private readonly options: RoundFinishOptions,
        //Время параметром, а не Date.now() внутри: иначе правило не проверить тестом.
        private readonly now: () => number,
        private readonly downtime?: DowntimeWatch,
    ) {
    }

    public async notify(event: NotificationEventOf<"serverStateUpdated">): Promise<void> {
        const at = this.now();

        for (const snapshot of event.snapshots) {
            await this.observe(snapshot, at);
        }
    }

    private async observe(snapshot: ServerProbeSnapshot, at: number): Promise<void> {
        const serverId = snapshot.config.id;

        if (snapshot.status === "offline") {
            //Ещё не перезапуск: сервер мог просто замолчать под нагрузкой. Запоминаем, сколько было,
            //и ждём, с чем вернётся. Застывшие данные в историю не пишем.
            if (!this.down.has(serverId)) {
                this.down.set(serverId, {since: at, before: this.playersBefore(serverId, at)});
            }
            return;
        }

        if (snapshot.status !== "online") {
            //unknown — сказать нечего: «неизвестно» это не ноль.
            return;
        }

        if (snapshot.failedChecks > 0) {
            //Неудача до порога offline: probe ещё online и показывает ПРОШЛЫЕ данные. Это не замер —
            //в историю не пишем, иначе застывшее число растягивало бы окно. Но если сервер был полным,
            //это может быть начало перезапуска: просим опрашивать часто, чтобы его не проглотить.
            this.silent(snapshot);
            return;
        }

        const players = snapshot.currentInfo?.players;

        if (players === undefined) {
            return;
        }

        //Сессия перезапустилась: счётчик обнулился — после offline, после короткого обрыва
        //или вовсе без него (перезапуск раунда внутри процесса).
        if (players <= this.options.emptyPlayers) {
            await this.restarted(snapshot, at);
            return;
        }

        //Сервер ответил с игроками — перезапуска не было: потерялась датаграмма или сервер
        //замолкал под нагрузкой, даже если успел уйти в offline.
        this.silentSince.delete(serverId);
        this.down.delete(serverId);

        const window = this.history.since(serverId, at - this.options.windowMs);

        this.history.record(serverId, {at, players});

        if (this.dropping.has(serverId)) {
            //Спад без перезапуска закончился — снова слушаем. Возврат к базе, а не таймер:
            //сервер наполняется постепенно, и таймер сработал бы посреди наполнения.
            if (isEpisodeOver(window, players)) {
                this.dropping.delete(serverId);
            }
            return;
        }

        if (!detectRoundFinish(window, players, this.options)) {
            return;
        }

        //Перезапуск, похоже, впереди: частый опрос на обычный срок режима, чтобы поймать простой.
        //Подписчикам ничего — скажем, когда перезапуск подтвердится.
        this.dropping.add(serverId);
        this.downtime?.watchClosely(serverId, undefined, "игроки расходятся — похоже, конец раунда");
    }

    private silent(snapshot: ServerProbeSnapshot): void {
        const serverId = snapshot.config.id;
        const players = snapshot.currentInfo?.players;

        if (this.silentSince.has(serverId) || players === undefined || players < this.options.minBase) {
            return;
        }

        this.silentSince.set(serverId, players);
        this.downtime?.watchClosely(serverId, this.options.silenceWatchMs, `A2S не ответил при ${players} игроках`);
    }

    //Перезапуск подтвердился. Сигнал — если сервер перед ним был полным; история прошлой сессии
    //к новой отношения не имеет и забывается. Повтора не будет: после сброса «было» — ноль, пока
    //сервер снова не наполнится. Простой дольше restartMaxDowntimeMs — уже не конец раунда, а авария
    //или обслуживание: «было N» часовой давности ничего не объясняет.
    private async restarted(snapshot: ServerProbeSnapshot, at: number): Promise<void> {
        const serverId = snapshot.config.id;
        const down = this.down.get(serverId);
        const before = down === undefined
            ? this.playersBefore(serverId, at)
            : at - down.since <= this.options.restartMaxDowntimeMs ? down.before : 0;

        this.history.reset(serverId);
        this.dropping.delete(serverId);
        this.silentSince.delete(serverId);
        this.down.delete(serverId);

        if (before >= this.options.minBase) {
            await this.publisher.notify({type: "roundFinish", snapshot, playersBefore: before});
        }
    }

    //Сколько было игроков перед обрывом: максимум минутного окна или число на момент первой неудачи.
    private playersBefore(serverId: number, at: number): number {
        const window = this.history.since(serverId, at - this.options.windowMs);

        return Math.max(0, this.silentSince.get(serverId) ?? 0, ...window.map(sample => sample.players));
    }
}
