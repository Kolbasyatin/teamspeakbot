import {EventEmitter} from "node:events";
import type {Logger} from "pino";

//Есть ли связь у самого мониторинга. Отвечает на один вопрос монитора: «сервер не отвечает —
//это сервер лёг или у нас пропала сеть?» Без него потеря сети у процесса выглядела как падение
//всех серверов сразу: ложные «упал» подписчикам, а потом такие же ложные «поднялся».
//
//Доводы, по порядку цены:
//  1. свидетели — другие наши хосты, ответившие ПОСЛЕ того, как этот сервер начал молчать.
//     Ответил хоть кто-то — сеть у нас есть, и молчание этого сервера про него самого.
//     Свидетель считается по хосту, а не по серверу: несколько серверов живут на одном IP,
//     и падение машины целиком не должно выглядеть как «у нас нет сети»;
//  2. контрольная точка — внешний адрес, не связанный с игровыми хостами (каталог Bohemia).
//     Ответ кэшируется ненадолго: без сети к порогу подходят все серверы разом.
//Не прошло ни то, ни другое — связи нет у нас, и монитор не объявляет offline.
//
//Чего здесь нет: часов опроса и решения, когда спрашивать. Спрашивает монитор — только когда
//неудача иначе сделала бы сервер offline, или когда запрос не ушёл с машины вовсе.
//
//Слабое место, принятое сознательно: если каталог Bohemia лежит и других хостов нет (или они
//лежат вместе с этим), падение сервера будет объявлено, только когда каталог вернётся.

//Контрольная точка: доступен ли внешний мир. Реализация — адаптер (HttpReachabilityCheck).
export interface ReachabilityCheck {
    readonly target: string;
    isReachable(): Promise<boolean>;
}

export interface NetworkLostEvent {
    at: Date;
    //Что не ответило: для лога и сообщения root.
    reason: string;
}

export interface NetworkRestoredEvent {
    lostAt: Date;
    at: Date;
}

export interface NetworkWatchEvents {
    lost: [NetworkLostEvent];
    restored: [NetworkRestoredEvent];
}

export interface NetworkWatchOptions {
    //Сколько верить последнему ответу контрольной точки.
    checkCacheMs: number;
}

export class NetworkWatch extends EventEmitter<NetworkWatchEvents> {
    //Хост → когда последний раз ответил главный источник на нём.
    private readonly lastSuccessAt = new Map<string, number>();
    private lostAt: number | undefined;
    private cached: {at: number; reachable: boolean} | undefined;
    private inFlight: Promise<boolean> | undefined;

    constructor(
        private readonly check: ReachabilityCheck | undefined,
        private readonly options: NetworkWatchOptions,
        private readonly logger: Logger,
        private readonly now: () => number = Date.now,
    ) {
        super();
    }

    //Главный источник на этом хосте ответил: сеть у нас есть.
    public recordSuccess(host: string): void {
        this.lastSuccessAt.set(host, this.now());
        this.markUp();
    }

    public isDown(): boolean {
        return this.lostAt !== undefined;
    }

    //Можно ли верить, что неудача — про сервер, а не про нас. failingSince — когда сервер начал
    //молчать: свидетель засчитывается, только если ответил позже.
    public async isOurNetworkUp(host: string, failingSince: number, reason: string): Promise<boolean> {
        const witness = this.findWitness(host, failingSince);

        if (witness !== undefined) {
            this.logger.debug({host, witness}, "Связь у нас есть: после начала молчания ответил другой хост");
            this.markUp();

            return true;
        }

        //Контрольной точки нет — судить не по чему, ведём себя как до NetworkWatch.
        if (!this.check) {
            return true;
        }

        const reachable = await this.checkReachable();

        if (reachable) {
            this.markUp();
        } else {
            this.markDown(`другие хосты молчат, ${this.check.target} недоступен; последняя неудача — ${host}: ${reason}`);
        }

        return reachable;
    }

    private findWitness(host: string, failingSince: number): string | undefined {
        for (const [candidate, at] of this.lastSuccessAt) {
            if (candidate !== host && at >= failingSince) {
                return candidate;
            }
        }

        return undefined;
    }

    private checkReachable(): Promise<boolean> {
        if (this.cached && this.now() - this.cached.at < this.options.checkCacheMs) {
            return Promise.resolve(this.cached.reachable);
        }

        //Один запрос на всех: без сети к порогу подходят все серверы почти одновременно.
        this.inFlight ??= this.runCheck().finally(() => {
            this.inFlight = undefined;
        });

        return this.inFlight;
    }

    private async runCheck(): Promise<boolean> {
        let reachable: boolean;

        try {
            reachable = await this.check!.isReachable();
        } catch (error) {
            this.logger.debug({error}, "Проверка связи упала");
            reachable = false;
        }

        this.cached = {at: this.now(), reachable};

        return reachable;
    }

    private markDown(reason: string): void {
        if (this.lostAt !== undefined) {
            return;
        }

        this.lostAt = this.now();
        this.emit("lost", {at: new Date(this.lostAt), reason});
    }

    private markUp(): void {
        if (this.lostAt === undefined) {
            return;
        }

        const lostAt = this.lostAt;

        this.lostAt = undefined;
        //Пока связи не было, контрольная точка запомнилась недоступной; верить этому дальше нельзя.
        this.cached = undefined;
        this.emit("restored", {lostAt: new Date(lostAt), at: new Date(this.now())});
    }
}
