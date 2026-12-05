import {createHash} from "node:crypto";
import type {Logger} from "pino";
import type {ServerMonitorConfig} from "../monitoring/MonitoredServer.js";
import {sourceHost, type ServerPollResult} from "../monitoring/ServerQuery.js";

//Обход каталога (итерация 28): отвечает ли каждый включённый сервер. Нужен потому, что сервер может
//сменить адрес, и узнать об этом было неоткуда: долгий offline ничем не отличался от обычного
//падения, а серверы без подписчиков не опрашиваются вовсе.
//
//Состояние — ячейка на сервер, перезаписываемая каждым обходом, а не журнал событий: /actual
//показывает, что неправда в каталоге СЕЙЧАС, и залипать там нечему. Удалённый или выключенный
//сервер в обход не попадает; правка его источников меняет отпечаток, и старая неудача к новому
//конфигу больше не относится.
//
//Опрос — разовый, мимо расписания и probe (тот же путь, что у кнопки «Проверить»): состояние
//монитора не меняется, подписчики ничего не получают.

export interface AuditState {
    serverId: number;
    //Отпечаток источников опроса, с которыми сделана проверка.
    fingerprint: string;
    checkedAt: Date;
    //undefined — на последней проверке сервер ответил.
    failingSince: Date | undefined;
    failedChecks: number;
    lastOkAt: Date | undefined;
    //Когда root сказано, что сервер молчит; undefined — не сказано.
    alertedAt: Date | undefined;
    //Как сервер назвал себя в последний раз (A2S).
    reportedName: string | undefined;
}

export interface ServerAuditStore {
    loadStates(): Promise<AuditState[]>;
    saveState(state: AuditState): Promise<void>;
}

//Что обходить: включённые серверы с источниками, уже собранные доменным правилом
//(buildMonitorConfigs). Чтение и сборка — у composition root.
export interface AuditTargetSource {
    findAuditTargets(): Promise<ServerMonitorConfig[]>;
}

export interface AuditChecker {
    check(config: ServerMonitorConfig): Promise<ServerPollResult>;
}

//Не ответил никто — сначала убедиться, что связь есть у нас (NetworkWatch).
export interface AuditNetwork {
    isOurNetworkUp(host: string, failingSince: number, reason: string): Promise<boolean>;
}

export interface AuditServer {
    id: number;
    name: string;
    gameAddress: string;
}

export type AuditAlert =
    | {kind: "silent"; server: AuditServer; failingSince: Date; lastOkAt: Date | undefined}
    | {kind: "answering"; server: AuditServer; failingSince: Date}
    | {kind: "renamed"; server: AuditServer; from: string; to: string};

export interface FailingServer {
    server: AuditServer;
    failingSince: Date;
    failedChecks: number;
    lastOkAt: Date | undefined;
}

export interface AuditReport {
    //Сколько серверов в каталоге сейчас.
    total: number;
    //Молчат на последней проверке, давние — первыми.
    failing: FailingServer[];
    //Ещё не проверены с текущими источниками: новые, только что поправленные, давно не проверявшиеся.
    unchecked: number;
    //Последняя проверка из тех, что учтены; undefined — не было ни одной.
    lastCheckedAt: Date | undefined;
    //Последний обход не засчитан: связи не было у нас.
    networkDown: boolean;
}

export interface ServerAuditOptions {
    intervalMs: number;
    alertAfterMs: number;
}

//Тревога — не раньше второй неудачи подряд, даже если alertAfterMs маленький: одна потерянная
//датаграмма не повод писать администратору.
const MIN_FAILED_CHECKS_FOR_ALERT = 2;
//Сколько серверов опрашивать одновременно. Обход раз в час, спешить некуда, а сотня
//одновременных UDP-запросов сама по себе выглядела бы как сетевой сбой.
const CONCURRENCY = 8;
//Без интервала (обход только по кнопке) — сколько верить старой проверке.
const DEFAULT_STALE_AFTER_MS = 3 * 3_600_000;

export class ServerAudit {
    private running: Promise<void> | undefined;
    private networkDown = false;

    public constructor(
        private readonly targets: AuditTargetSource,
        private readonly store: ServerAuditStore,
        private readonly checker: AuditChecker,
        private readonly network: AuditNetwork | undefined,
        private readonly onAlerts: (alerts: AuditAlert[]) => void,
        private readonly options: ServerAuditOptions,
        private readonly logger: Logger,
        private readonly now: () => number = Date.now,
    ) {
    }

    //Обход по расписанию: серверы, проверенные меньше полуинтервала назад, пропускаются — иначе
    //каждый рестарт бота добавлял бы проверку. force — по кнопке: проверить всех сейчас.
    //Обход один на процесс: второй вызов дожидается идущего.
    public async run(force: boolean = false): Promise<void> {
        if (this.running) {
            return this.running;
        }

        this.running = this.sweep(force).finally(() => {
            this.running = undefined;
        });

        return this.running;
    }

    public async report(): Promise<AuditReport> {
        const [targets, states] = await Promise.all([this.targets.findAuditTargets(), this.loadStates()]);

        return buildAuditReport(targets, states, new Date(this.now()), this.staleAfterMs(), this.networkDown);
    }

    private async sweep(force: boolean): Promise<void> {
        const startedAt = this.now();
        const [targets, states] = await Promise.all([this.targets.findAuditTargets(), this.loadStates()]);
        const due = targets.filter(target => force || isDue(states.get(target.id), target, startedAt, this.options.intervalMs));

        if (due.length === 0) {
            return;
        }

        const results = await mapLimited(due, CONCURRENCY, async target => ({
            target,
            result: await this.checker.check(target).catch((error: unknown): ServerPollResult => {
                this.logger.warn({error, serverId: target.id}, "Обход: проверка сервера упала");

                return {alive: false, info: {}};
            }),
        }));

        //Не ответил никто — может быть, это мы без сети. Ответил хоть один — значит, связь есть.
        if (!results.some(item => item.result.alive)) {
            const first = results[0]!.target;
            const networkUp = await this.network?.isOurNetworkUp(
                sourceHost(first.primarySource.query),
                startedAt,
                "обход каталога: не ответил ни один сервер",
            ) ?? true;

            if (!networkUp) {
                this.networkDown = true;
                this.logger.warn({servers: results.length}, "Обход каталога не засчитан: связи нет у мониторинга");

                return;
            }
        }

        this.networkDown = false;
        const at = new Date(this.now());
        const alerts: AuditAlert[] = [];

        for (const {target, result} of results) {
            const next = advanceAuditState(states.get(target.id), target, result, at, {
                alertAfterMs: this.options.alertAfterMs,
                staleAfterMs: this.staleAfterMs(),
            });

            alerts.push(...next.alerts);

            try {
                await this.store.saveState(next.state);
            } catch (error) {
                this.logger.error({error, serverId: target.id}, "Обход: не удалось сохранить результат проверки");
            }
        }

        const failing = results.filter(item => !item.result.alive).map(item => item.target.id);

        this.logger.info({checked: results.length, failing}, "Обход каталога завершён");

        if (alerts.length > 0) {
            this.onAlerts(alerts);
        }
    }

    private async loadStates(): Promise<Map<number, AuditState>> {
        return new Map((await this.store.loadStates()).map(state => [state.serverId, state]));
    }

    //Проверка старше этого не учитывается: сервер долго не обходили (был выключен, бот лежал),
    //и то, что о нём известно, к сейчас не относится.
    private staleAfterMs(): number {
        return this.options.intervalMs > 0 ? this.options.intervalMs * 3 : DEFAULT_STALE_AFTER_MS;
    }
}

//Отпечаток источников: правка любого из них (адрес, порт, тип, включение) меняет его.
//Порядок источников не влияет — сортируются по id.
export function sourcesFingerprint(config: ServerMonitorConfig): string {
    const sources = [...config.sources]
        .sort((left, right) => left.id - right.id)
        .map(source => [source.id, source.role, source.query]);

    return createHash("sha1").update(JSON.stringify(sources)).digest("hex");
}

//Прошлая проверка относится к этому серверу как он есть сейчас: те же источники и не слишком давно.
function relevantState(previous: AuditState | undefined, config: ServerMonitorConfig, now: number, staleAfterMs: number): AuditState | undefined {
    return previous
    && previous.fingerprint === sourcesFingerprint(config)
    && now - previous.checkedAt.getTime() <= staleAfterMs
        ? previous
        : undefined;
}

function isDue(previous: AuditState | undefined, config: ServerMonitorConfig, now: number, intervalMs: number): boolean {
    return !previous
        || previous.fingerprint !== sourcesFingerprint(config)
        || now - previous.checkedAt.getTime() >= intervalMs / 2;
}

export interface AuditAdvanceOptions {
    alertAfterMs: number;
    staleAfterMs: number;
}

//Чистое правило: прошлое состояние + результат проверки → новое состояние и что сказать root.
export function advanceAuditState(
    previous: AuditState | undefined,
    config: ServerMonitorConfig,
    result: ServerPollResult,
    at: Date,
    options: AuditAdvanceOptions,
): {state: AuditState; alerts: AuditAlert[]} {
    const base = relevantState(previous, config, at.getTime(), options.staleAfterMs);
    const server = auditServer(config);
    const fingerprint = sourcesFingerprint(config);
    const alerts: AuditAlert[] = [];

    if (result.alive) {
        const name = result.info.serverName;

        if (base?.alertedAt && base.failingSince) {
            alerts.push({kind: "answering", server, failingSince: base.failingSince});
        }

        //Только при тех же источниках: после правки адреса новое имя ожидаемо.
        if (base?.reportedName && name && base.reportedName !== name) {
            alerts.push({kind: "renamed", server, from: base.reportedName, to: name});
        }

        return {
            state: {
                serverId: config.id,
                fingerprint,
                checkedAt: at,
                failingSince: undefined,
                failedChecks: 0,
                lastOkAt: at,
                alertedAt: undefined,
                reportedName: name ?? base?.reportedName,
            },
            alerts,
        };
    }

    const failingSince = base?.failingSince ?? at;
    const failedChecks = (base?.failingSince ? base.failedChecks : 0) + 1;
    //Когда отвечал — даже если источники с тех пор поправили: это факт про сервер, а не про конфиг.
    const lastOkAt = base?.lastOkAt ?? previous?.lastOkAt;
    let alertedAt = base?.alertedAt;

    if (!alertedAt
        && failedChecks >= MIN_FAILED_CHECKS_FOR_ALERT
        && at.getTime() - failingSince.getTime() >= options.alertAfterMs) {
        alertedAt = at;
        alerts.push({kind: "silent", server, failingSince, lastOkAt});
    }

    return {
        state: {
            serverId: config.id,
            fingerprint,
            checkedAt: at,
            failingSince,
            failedChecks,
            lastOkAt,
            alertedAt,
            reportedName: base?.reportedName,
        },
        alerts,
    };
}

//Отчёт для /actual: только серверы каталога как он есть сейчас и только проверки, относящиеся
//к их текущим источникам.
export function buildAuditReport(
    targets: readonly ServerMonitorConfig[],
    states: ReadonlyMap<number, AuditState>,
    now: Date,
    staleAfterMs: number,
    networkDown: boolean,
): AuditReport {
    const failing: FailingServer[] = [];
    let unchecked = 0;
    let lastCheckedAt: Date | undefined;

    for (const target of targets) {
        const state = relevantState(states.get(target.id), target, now.getTime(), staleAfterMs);

        if (!state) {
            unchecked++;
            continue;
        }

        if (!lastCheckedAt || state.checkedAt > lastCheckedAt) {
            lastCheckedAt = state.checkedAt;
        }

        if (state.failingSince) {
            failing.push({
                server: auditServer(target),
                failingSince: state.failingSince,
                failedChecks: state.failedChecks,
                lastOkAt: state.lastOkAt,
            });
        }
    }

    failing.sort((left, right) => left.failingSince.getTime() - right.failingSince.getTime());

    return {total: targets.length, failing, unchecked, lastCheckedAt, networkDown};
}

function auditServer(config: ServerMonitorConfig): AuditServer {
    return {id: config.id, name: config.name, gameAddress: config.gameAddress};
}

async function mapLimited<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const index = next++;

            results[index] = await map(items[index]!);
        }
    };

    await Promise.all(Array.from({length: Math.min(limit, items.length)}, worker));

    return results;
}
