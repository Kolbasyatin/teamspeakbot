import type {NotificationEvent, NotificationEventOf, Notifier, RoundFinishReason} from "../notifications/events.js";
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
}

//Наблюдатель за концом раунда: обычный потребитель события «серверы опрошены».
//
//Дополнительного опроса не делает — берёт игроков из того же события, что и табло TeamSpeak.
//Про Telegram, подписки и текст не знает ничего: его дело — заметить и сказать «похоже, вот это».
//Публикация события потребителем не нова, так же устроен StateSync.
//
//Признаков конца раунда два, и сигнал — один на эпизод, по какому бы признаку он ни пришёл:
//  «drop»    — игроки расходятся (до 1.9.0.42 так кончался каждый раунд: на экране итогов выходили
//              в меню, до перезапуска ~100 с). Сразу же — частый опрос: перезапуск впереди;
//  «restart» — перезапуск уже идёт. С 1.9.0.42 выход с экрана итогов требует подтверждения,
//              игроки досиживают до перезапуска, и спада нет (итерация 26, замер по armaplayers:
//              до патча до конца не досиживали 13–35 %, после — 0–6 %). Признак — обрыв A2S на
//              полном сервере: по первой неудаче включаем частый опрос, а сигналим, когда перезапуск
//              подтвердился — сервер ушёл в offline или вернулся пустым.
//
//В ServerProbe этого нет намеренно: мониторинг не должен знать, что такое раунд.
export class RoundFinishWatcher implements Notifier<"serverStateUpdated"> {
    //Сервер, по которому уже сигналили в текущем эпизоде. Без этого сообщение уходило бы
    //на каждом замере спада — а он длится полминуты.
    private readonly silenced = new Set<number>();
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
            //Уход в offline — это перезапуск. Был сервер полным — это и есть конец раунда.
            await this.restarted(snapshot, at);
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

        //Сессия перезапустилась, оставшись доступной: счётчик обнулился без offline. Бывает
        //и без обрыва A2S (перезапуск раунда внутри процесса), и после короткого обрыва.
        if (players <= this.options.emptyPlayers) {
            await this.restarted(snapshot, at);
            return;
        }

        //Сервер ответил с игроками — обрыв не подтвердился (потерялась датаграмма).
        this.silentSince.delete(serverId);

        const window = this.history.since(serverId, at - this.options.windowMs);

        this.history.record(serverId, {at, players});

        if (this.silenced.has(serverId)) {
            //Эпизод закрыт — снова слушаем. Возврат к базе, а не таймер: после перезапуска сервер
            //наполняется постепенно, и таймер сработал бы посреди наполнения.
            if (isEpisodeOver(window, players)) {
                this.silenced.delete(serverId);
            }
            return;
        }

        if (!detectRoundFinish(window, players, this.options)) {
            return;
        }

        //Перезапуск впереди: частый опрос на обычный срок режима, чтобы поймать простой.
        this.downtime?.watchClosely(serverId, undefined, "игроки расходятся — похоже, конец раунда");
        await this.signal(snapshot, Math.max(...window.map(sample => sample.players)), "drop");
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

    //Перезапуск подтвердился. Сигнал — если сервер перед ним был полным и про этот эпизод
    //ещё не говорили; история прошлой сессии к новой отношения не имеет и забывается.
    private async restarted(snapshot: ServerProbeSnapshot, at: number): Promise<void> {
        const serverId = snapshot.config.id;
        const window = this.history.since(serverId, at - this.options.windowMs);
        const before = Math.max(0, this.silentSince.get(serverId) ?? 0, ...window.map(sample => sample.players));
        const alreadySaid = this.silenced.has(serverId);

        this.history.reset(serverId);
        this.silenced.delete(serverId);
        this.silentSince.delete(serverId);

        if (!alreadySaid && before >= this.options.minBase) {
            await this.signal(snapshot, before, "restart");
        }
    }

    private async signal(snapshot: ServerProbeSnapshot, playersBefore: number, reason: RoundFinishReason): Promise<void> {
        if (reason === "drop") {
            this.silenced.add(snapshot.config.id);
        }

        await this.publisher.notify({type: "roundFinish", snapshot, playersBefore, reason});
    }
}
