import type {ServerMonitorConfig} from "./MonitoredServer.js";
import type {ServerPollResult, ServerQueryResult} from "./ServerQuery.js";
import {EventEmitter} from "node:events";
import type {Logger} from "pino";

export type ServerStatus = 'online' | 'offline' | 'unknown'

//Слепок состояния probe для внешнего мира. Данные здесь ровно одни — те, за которые ручается
//текущий статус: у сервера не online их нет, и взять протухшее значение снаружи невозможно.
//Пережившие падение данные остаются приватными внутри probe — потребителя у них нет, а появится
//(«было 12 игроков 6 минут назад»), поле вернётся вместе с отметкой времени: без неё оно бесполезно.
export interface ServerProbeSnapshot {
    config: ServerMonitorConfig;
    status: ServerStatus;
    failedChecks: number;
    currentInfo: ServerQueryResult | undefined;
    statusSince: Date;
}

//С чего probe начинает после рестарта процесса (итерация 22): статус и момент, с которого он
//держится, сохранённые до рестарта. Без него probe начинает с unknown, и первый же опрос даёт
//переход unknown → online — «is online» всем подписчикам и «онлайн 1 минуту» в /status.
//unknown не восстанавливается: о нём сказать нечего, с него и так начинают.
export interface RestoredProbeState {
    status: "online" | "offline";
    since: Date;
}

//Карта событий: имена и типы аргументов проверяются компилятором, опечатка больше не даст
//тихого no-op. Событий ровно два — только переходы статуса, на которые есть подписчики.
export interface ServerProbeEvents {
    online: [ServerProbeSnapshot];
    offline: [ServerProbeSnapshot];
}

export class ServerProbe extends EventEmitter<ServerProbeEvents> {
    private status: ServerStatus;
    private failedChecks: number = 0;
    private statusSince: Date;
    //Последние успешно полученные данные. Живут дольше одного опроса намеренно: пока сервер
    //в дребезге (неудачи есть, но порога не достигли), он ещё считается online и показывать
    //надо их. Наружу отдаются только через currentInfo, то есть пока статус это подтверждает.
    private lastKnownInfo: ServerQueryResult | undefined;

    constructor(
        private readonly serverData: ServerMonitorConfig,
        private maxFailedChecks: number = 5,
        private logger: Logger,
        restored?: RestoredProbeState,
    ) {
        super();
        this.status = restored?.status ?? 'unknown';
        this.statusSince = restored?.since ?? new Date();

        //Восстановленный offline — это сервер, уже дошедший до порога: счётчик ставится на порог,
        //как если бы probe сам туда пришёл. Иначе снапшот показывал бы offline с нулём неудач.
        if (restored?.status === 'offline') {
            this.failedChecks = maxFailedChecks;
        }
    }

    //Порог offline — параметром опроса, а не только конструктора: его выбирает политика опроса
    //(PollPolicy), и в режиме «ожидается простой» он ниже обычного. Без параметра — обычный.
    public handleResult(result: ServerPollResult, maxFailedChecks: number = this.maxFailedChecks): void {
        const previousStatus = this.status;
        //Статус сервера определяется только лишь тем, ответил ли ГЛАВНЫЙ источник. Если да,
        //то сервер точно online. Данные второстепенных источников на статус не влияют:
        //их молчание означает "поле неизвестно", а не "сервер лёг".
        if (result.alive) {
            this.statusSuccess(result.info);
        } else {
            this.statusFailure(maxFailedChecks);
        }

        this.commitChanges(previousStatus);
    }

    //Сделает ли ещё одна неудача сервер offline. Монитор спрашивает перед тем, как её засчитать:
    //на этом шаге нужна уверенность, что молчит сервер, а не наша сеть (NetworkWatch).
    public wouldGoOffline(maxFailedChecks: number = this.maxFailedChecks): boolean {
        return this.status !== 'offline' && this.failedChecks + 1 >= maxFailedChecks;
    }

    //Забыть серию неудач, не меняя статуса. Монитор зовёт после возврата связи у самого мониторинга:
    //неудачи, накопленные без сети, о сервере ничего не говорят. Offline остаётся offline —
    //его снимет только ответ сервера.
    public forgetFailures(): void {
        if (this.status !== 'offline') {
            this.failedChecks = 0;
        }
    }

    public getSnapshot(): ServerProbeSnapshot {
        return {
            config: this.serverData,
            status: this.status,
            failedChecks: this.failedChecks,
            currentInfo: this.status === 'online' ? this.lastKnownInfo : undefined,
            statusSince: this.statusSince,
        };
    }

    private statusSuccess(result: ServerQueryResult): void {
        this.status = 'online';
        this.failedChecks = 0;
        this.lastKnownInfo = result;
    }

    private statusFailure(maxFailedChecks: number) {
        //Счётчик нужен только на пути к offline, поэтому ограничен порогом:
        //иначе у давно лежащего сервера он растёт неограниченно и теряет смысл.
        //Порог может смениться между опросами: накопленные под старым порогом неудачи
        //засчитываются и под новым, поэтому сниженный порог срабатывает сразу.
        this.failedChecks = Math.min(this.failedChecks + 1, maxFailedChecks);

        if (this.failedChecks >= maxFailedChecks) {
            this.status = 'offline';
        }
    }

    private commitChanges(previousServerStatus: ServerStatus): void {
        //FIXME: Тут грязновато немного. Я добавляю просто свойство времени действия текущего статуса statusSince,
        // хотя правильнее нужно вводить что то типа объекта ProbeState.
        if (this.isStatusChanged(this.status, previousServerStatus)) {
            this.statusSince = new Date();
            this.emitStatusEvents();
        }
    }

    private isStatusChanged(currentStatus: ServerStatus, previousStatus: ServerStatus): boolean {
        return currentStatus !== previousStatus;
    }

    private emitStatusEvents(): void {
        const snapshot = this.getSnapshot();

        if (this.status === 'online') {
            this.logger.debug(`${this.serverData.name} is online`)
            this.emit('online', snapshot);
        }

        if (this.status === 'offline') {
            this.logger.debug(`${this.serverData.name} is offline`)
            this.emit('offline', snapshot);
        }
    }
    
    public getServerName(): string {
        return this.serverData.name;
    }

}
