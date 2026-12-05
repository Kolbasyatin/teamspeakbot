import "dotenv-flow/config";
import {ServerMonitor} from "./monitoring/ServerMonitor.js";
import {A2sQuerier} from "./queriers/A2sQuerier.js";
import {RestQuerier} from "./queriers/RestQuerier.js";
import {BohemiaLobbyQuerier} from "./queriers/BohemiaLobbyQuerier.js";
import {HttpReachabilityCheck} from "./queriers/HttpReachabilityCheck.js";
import {NetworkWatch} from "./monitoring/NetworkWatch.js";
import {renderNetworkLost, renderNetworkRestored} from "./telegram/NetworkNoticeMessage.js";
import {sendToSubscriber} from "./telegram/subscriberDelivery.js";
import {BiTokenProvider} from "./queriers/BiTokenProvider.js";
import {log} from "./logger.js";
import {AdminServer} from "./admin/AdminServer.js";
import {ServerRepository} from "./persistence/ServerRepository.js";
import {SubscriptionRepository} from "./persistence/SubscriptionRepository.js";
import {PlayerSubscriptionRepository} from "./persistence/PlayerSubscriptionRepository.js";
import {RoleRepository} from "./persistence/RoleRepository.js";
import {ServerAdminRepository} from "./persistence/ServerAdminRepository.js";
import {ServerAdmin} from "./servers/ServerAdmin.js";
import {checkableServer} from "./servers/ServerAdminModel.js";
import {ServerAdminCommands} from "./telegram/ServerAdminCommands.js";
import {AdminCatalogListing} from "./telegram/AdminCatalogListing.js";
import {FeedbackCommands} from "./telegram/FeedbackCommands.js";
import {FeedbackRepository} from "./persistence/FeedbackRepository.js";
import {AccessControl} from "./access/AccessControl.js";
import {createPool} from "mariadb";
import {SocksProxyAgent} from "socks-proxy-agent";
import {
    dbConfig,
    properties,
    syncConfig,
    tgProperties,
    monitorProperties,
    stateSyncProperties,
    buildProperties,
    roundFinishProperties,
    teamSpeakChannelNames,
    teamSpeakQueryProperties,
    bohemiaProperties,
    playerObserverProperties,
    serverAuditProperties,
} from "./properties.js";
import {notifierConfig} from "./notifierConfig.js";
import {NotificationDispatcher} from "./notifications/NotificationDispatcher.js";
import {subscribe, type NotificationSubscription} from "./notifications/events.js";
import {PerSubscriberNotifier} from "./notifications/PerSubscriberNotifier.js";
import {RoundFinishNotifier} from "./notifications/RoundFinishNotifier.js";
import {RoundFinishWatcher, type RoundFinishPublisher} from "./rounds/RoundFinishWatcher.js";
import {InMemoryPlayerHistory} from "./rounds/PlayerHistory.js";
import {SubscribedOnlyNotifier} from "./notifications/SubscribedOnlyNotifier.js";
import {TeamSpeakChannelNotifier} from "./notifications/TeamSpeakChannelNotifier.js";
import {LatestOnlyNotifier} from "./notifications/LatestOnlyNotifier.js";
import {StateSync} from "./notifications/StateSync.js";
import {ChangesOnlyNotifier} from "./notifications/ChangesOnlyNotifier.js";
import {type ScheduledTask, Scheduler} from "./monitoring/Scheduler.js";
import {LogNotifier, summarizeForLog} from "./notifications/LogNotifier.js";
import {ChannelDescriptionRenderer} from "./teamspeak/ChannelDescriptionRenderer.js";
import {TelegramBot} from "./telegram/TelegramBot.js";
import {TeamSpeakCommands} from "./telegram/TeamSpeakCommands.js";
import {SubscriptionCommands} from "./telegram/SubscriptionCommands.js";
import {AccessCommands, type ChatMenus} from "./telegram/AccessCommands.js";
import {ChatListCommands} from "./telegram/ChatListCommands.js";
import {ChatDirectoryRepository} from "./persistence/ChatDirectoryRepository.js";
import {ChatHistoryRepository} from "./persistence/ChatHistoryRepository.js";
import {CommandJournal} from "./telegram/CommandJournal.js";
import {BroadcastRepository} from "./persistence/BroadcastRepository.js";
import {BroadcastRunner} from "./broadcasts/BroadcastRunner.js";
import {BroadcastCommands} from "./telegram/BroadcastCommands.js";
import {TelegramBroadcastSender} from "./telegram/TelegramBroadcastSender.js";
import {renderReport} from "./telegram/BroadcastMessages.js";
import {createAccessGuard} from "./telegram/AccessGuard.js";
import {buildPlayerFeature, type ChatSender} from "./players/buildPlayerFeature.js";
import {TelegramStatusNotifier, type ServerStatusEventType} from "./notifications/TelegramStatusNotifier.js";
import {TeamSpeakConnection} from "./teamspeak/TeamSpeakConnection.js";
import {TeamSpeakClient} from "./teamspeak/TeamSpeakClient.js";
import {Bot, type InlineKeyboard} from "grammy";
import {retry} from "./retry.js";
import {buildMonitorConfigs, type BuildNotice} from "./monitoring/buildMonitorConfigs.js";
import type {ServerMonitorConfig} from "./monitoring/MonitoredServer.js";
import type {ServerPollResult} from "./monitoring/ServerQuery.js";
import {lastConfirmedAt, restorableStates} from "./monitoring/ServerStateMemory.js";
import {ServerStateRepository} from "./persistence/ServerStateRepository.js";
import {StatusDeliveryRepository} from "./persistence/StatusDeliveryRepository.js";
import {StatusDeliveryJournal} from "./notifications/StatusDeliveryJournal.js";
import {StateStoreNotifier} from "./notifications/StateStoreNotifier.js";
import {renderStartupNotice, type StartupReport} from "./telegram/StartupNoticeMessage.js";
import {ServerAudit} from "./servers/ServerAudit.js";
import {ServerAuditRepository} from "./persistence/ServerAuditRepository.js";
import {ServerAuditCommands} from "./telegram/ServerAuditCommands.js";
import {renderAuditAlert} from "./telegram/ServerAuditMessage.js";

//Предупреждения сборки конфигов — единственное место, где они превращаются в текст.
//switch, а не if: новый вариант BuildNotice обязан получить свою ветку, иначе присваивание
//в never не скомпилируется и предупреждение потерялось бы молча.
function logBuildNotice(notice: BuildNotice): void {
    switch (notice.type) {
        case "noEnabledSources":
            log.warn(
                {serverId: notice.serverId, name: notice.serverName},
                "У сервера нет включённых источников опроса — он пропущен",
            );
            return;
        case "primaryFallback":
            log.warn(
                {serverId: notice.serverId, name: notice.serverName, sourceId: notice.sourceId},
                "Нет включённого primary-источника — статус определяет самый приоритетный из оставшихся",
            );
            return;
        case "invalidSource":
            log.warn(
                {serverId: notice.serverId, name: notice.serverName, sourceId: notice.sourceId, reason: notice.reason},
                "Источник опроса с непригодным конфигом исключён из опроса",
            );
            return;
        default: {
            const unhandled: never = notice;
            log.warn({notice: unhandled}, "Неизвестное предупреждение сборки конфигов");
        }
    }
}

//Владелец табло TeamSpeak — чат, а чаты адресуются числовым id. @username каналу годится
//для отправки, но подписки лежат по числу, поэтому владельцем табло он быть не может:
//в этом случае фильтра нет вовсе, и табло показывает всё опрашиваемое, как до подписок.
function parseBoardChatId(channelId: string): number | undefined {
    const parsed = Number(channelId);

    return channelId !== "" && Number.isSafeInteger(parsed) ? parsed : undefined;
}

//БД может подняться позже нас (в compose она стартует рядом), поэтому первое чтение серверов
//не должно ронять процесс. Суммарно даёт около 90 секунд на готовность MariaDB.
const startupDbRetry = {
    attempts: 10,
    initialDelayMs: 1_000,
    maxDelayMs: 15_000,
} as const;

async function main(): Promise<any> {
    //Реализации опроса живут здесь: монитор про протоколы не знает. Добавление типа запроса
    //в ServerQueryConfig валит сборку, пока сюда не добавят его querier.
    //Токен Bohemia один на процесс: его добывает соседний сервис arma-reforger-hz, а здесь он
    //только кэшируется и раздаётся всем bohemia-источникам. Пустой BOHEMIA_TOKEN_URL — источники
    //этого типа молчат, остальное работает как раньше.
    const biTokens = new BiTokenProvider({
        url: bohemiaProperties.tokenUrl,
        timeoutMs: bohemiaProperties.tokenTimeoutMs,
        refreshLeadMs: bohemiaProperties.tokenRefreshLeadMs,
    }, log);
    //Связь у самого мониторинга: прежде чем объявить сервер offline, убедиться, что сеть пропала
    //не у нас. Контрольная точка — каталог Bohemia: с игровыми хостами он не связан.
    //Пустой BOHEMIA_LOBBY_URL — проверять не по чему, остаются только свидетели-хосты.
    const networkWatch = new NetworkWatch(
        bohemiaProperties.lobbyUrl
            ? new HttpReachabilityCheck(bohemiaProperties.lobbyUrl, monitorProperties.networkCheckTimeoutMs)
            : undefined,
        {checkCacheMs: monitorProperties.networkCheckCacheMs},
        log,
    );
    const monitor: ServerMonitor = new ServerMonitor(monitorProperties, log, {
        a2s: new A2sQuerier(log),
        rest: new RestQuerier(log),
        bohemia: new BohemiaLobbyQuerier(bohemiaProperties, biTokens, log),
    }, Date.now, networkWatch);
    //Одно query-подключение к TeamSpeak на процесс: его делят нотифаер и команды бота.
    const teamSpeakConnection = new TeamSpeakConnection(properties, log, teamSpeakQueryProperties.timeoutMs);
    const teamSpeakClient = new TeamSpeakClient(teamSpeakConnection);
    const pool = createPool(dbConfig);
    const serverRepository = new ServerRepository(pool);
    const subscriptionRepository = new SubscriptionRepository(pool);
    const playerSubscriptionRepository = new PlayerSubscriptionRepository(pool);
    //Память между рестартами (итерация 22): статусы серверов и что какому чату о них сказано.
    //Читаются при старте, до первого опроса (restoreMemory ниже).
    const serverStateRepository = new ServerStateRepository(pool);
    const statusDeliveries = new StatusDeliveryJournal(
        new StatusDeliveryRepository(pool),
        log.child({component: "telegram"}),
    );
    //Права на команды бота (rbac.md). Root — из конфига, назначения — из базы, состав ролей — в коде.
    //Потерянное право забирает с собой то, чем чат пользовался по нему: подписки остались бы
    //и продолжали слать уведомления тому, кто управлять ими уже не может.
    const access = new AccessControl(
        new RoleRepository(pool),
        new Set(tgProperties.rootChatIds),
        async (chatId, lost) => {
            if (lost.has("ROLE_PLAYER_WATCH")) {
                await playerSubscriptionRepository.removeAllForChat(chatId);
            }

            if (lost.has("ROLE_SERVER_SUBSCRIBE")) {
                await subscriptionRepository.unsubscribeAll(chatId);
                await syncMonitorServersFromRepository();
            }
        },
        log.child({component: "access"}),
    );
    const adminWebServer = new AdminServer({
        port: syncConfig.port
    })

    //Чей список показывает табло в TeamSpeak. Отдельной настройки нет намеренно: табло — это окно
    //в подписки канала, который и так задан в TELEGRAM_CHANNEL_ID (telegram.md, §5.3).
    //@username каналу тоже допустим для отправки, но подписки хранятся по числовому chat_id,
    //поэтому владельцем табло он быть не может.
    const boardChatId = parseBoardChatId(tgProperties.channelId);
    //Обновляется вместе со списком опроса — тем же вызовом, что пересобирает мониторинг.
    let boardServerIds: ReadonlySet<number> = new Set();

    //Telegram доступен только при непустом токене: grammy бросает "Empty token!" в конструкторе.
    //Один Bot на процесс — его делят команды бота и отправка уведомлений.
    const telegramApi = tgProperties.token
        ? new Bot(tgProperties.token, tgProperties.proxyUrl
            ? {
                client: {
                    baseFetchConfig: {
                        agent: new SocksProxyAgent(tgProperties.proxyUrl, {
                            timeout: 60_000,
                        }),
                        compress: true,
                    },
                },
            }
            : {})
        : undefined;

    //Наблюдение за игроками (соседний сервис armaplayers). Кольцо: команды нужны боту при сборке,
    //а отправка уведомлений живёт у бота. Разрывается тем же приёмом, что и roundFinishPublisher
    //ниже — объект создаётся раньше, а вызывается заведомо позже, уже во время работы.
    //Троттлинг общий: sender у бота один, и лимит Bot API тоже один на бота.
    const chatSender: ChatSender = {
        send: async (chatId: number, text: string, keyboard?: InlineKeyboard): Promise<void> => {
            await telegramBot?.sender.send(chatId, text, keyboard);
        },
    };
    //Пустой PLAYERS_API_URL или PLAYERS_API_TOKEN выключает тему целиком: ни команд, ни фоновых задач.
    const playerFeature = buildPlayerFeature(
        playerObserverProperties,
        playerSubscriptionRepository,
        subscriptionRepository,
        chatSender,
        log,
    );

    if (!playerFeature) {
        log.info("PLAYERS_API_URL или PLAYERS_API_TOKEN пуст — команды и уведомления про игроков отключены");
    }
    //Меню по правам строит бот, а нужно оно командам доступа, которые собираются раньше бота.
    //Кольцо разрывается так же, как у chatSender: вызывается заведомо после сборки.
    const chatMenus: ChatMenus = {
        menuFor: permissions => telegramBot?.menuFor(permissions) ?? [],
        publishChatMenu: async (chatId, permissions) => {
            await telegramBot?.publishChatMenu(chatId, permissions);
        },
    };
    //Управление серверами из бота (итерация 14). Любая успешная правка пересобирает список опроса;
    //syncServers пересоздаёт probe только у изменённых серверов. Отказ пересборки не должен
    //превращать уже сохранённую правку в «ошибку» для администратора — только в лог.
    const serverAdmin = new ServerAdmin(new ServerAdminRepository(pool), async () => {
        await syncMonitorServersFromRepository().catch(error => {
            log.error({error}, "Не удалось пересобрать список опроса после правки серверов");
        });
    });
    const serverAdminCommands = new ServerAdminCommands(serverAdmin, {
        check: async serverId => {
            const server = await serverAdmin.server(serverId);

            if (!server) {
                return undefined;
            }

            const {configs, notices} = buildMonitorConfigs([checkableServer(server)]);

            notices.forEach(logBuildNotice);

            return configs[0] ? monitor.checkOnce(configs[0]) : undefined;
        },
    }, log.child({component: "serverAdmin"}));
    //Обратная связь. Куда — FEEDBACK_CHAT_ID, а если пусто, всем root: им бот писать может, они ему
    //писали. Отправка — через sender бота с его троттлингом, тем же поздним связыванием, что chatSender.
    const feedbackRecipients = tgProperties.feedbackChatIds.length > 0
        ? tgProperties.feedbackChatIds
        : tgProperties.rootChatIds;
    const feedbackCommands = new FeedbackCommands(
        new FeedbackRepository(pool),
        subscriptionRepository,
        {
            send: async (chatId, html) => {
                if (!telegramBot) {
                    throw new Error("Telegram отключён");
                }

                return telegramBot.sender.sendForId(chatId, html);
            },
        },
        feedbackRecipients,
        log.child({component: "feedback"}),
    );
    //Обход каталога (итерация 28): отвечают ли все включённые серверы, в том числе без подписчиков.
    //Опрос разовый, мимо probe — тем же checkOnce, что у кнопки «Проверить». Молчащий дольше
    //SERVER_AUDIT_ALERT_AFTER_MS — сообщение root; что молчит сейчас — /actual.
    const serverAudit = new ServerAudit(
        {
            findAuditTargets: async () => {
                const {configs, notices} = buildMonitorConfigs(await serverRepository.findCatalogStored());

                notices.forEach(logBuildNotice);

                return configs;
            },
        },
        new ServerAuditRepository(pool),
        {check: config => monitor.checkOnce(config)},
        networkWatch,
        alerts => {
            const now = new Date();

            for (const alert of alerts) {
                log.warn({kind: alert.kind, serverId: alert.server.id}, "Обход каталога: сообщение root");
                tellRoot(renderAuditAlert(alert, now), "об обходе каталога");
            }
        },
        serverAuditProperties,
        log.child({component: "serverAudit"}),
    );
    const accessCommands = new AccessCommands(access, subscriptionRepository, chatMenus, log.child({component: "access"}));
    //Журнал команд и история чата (итерация 23): пишет страж прав, читает /chats <chat_id>.
    const chatHistory = new ChatHistoryRepository(pool);
    //Рассылки (итерация 24). Транспорт — общий sender бота с его ограничителем частоты, тем же поздним
    //связыванием, что chatSender: бот собирается позже наборов команд.
    const broadcastRepository = new BroadcastRepository(pool);
    const broadcastTransport = {
        send: async (chatId: number, html: string): Promise<void> => {
            if (!telegramBot) {
                throw new Error("Telegram отключён");
            }
            await telegramBot.sender.send(chatId, html);
        },
        copy: async (chatId: number, fromChatId: number, messageId: number): Promise<void> => {
            if (!telegramBot) {
                throw new Error("Telegram отключён");
            }
            await telegramBot.sender.copy(chatId, fromChatId, messageId);
        },
    };
    const broadcastRunner = new BroadcastRunner(
        broadcastRepository,
        new TelegramBroadcastSender(broadcastTransport),
        (broadcast, counts) => broadcastTransport.send(broadcast.authorChatId, renderReport(broadcast, counts)),
        log.child({component: "broadcast"}),
    );

    if (tgProperties.rootChatIds.length === 0) {
        log.warn("TELEGRAM_ROOT_CHAT_IDS пуст — раздавать права некому, команды про игроков недоступны никому");
    }

    //Наборы команд перечислены здесь, потому что зависимости у них разные и живут они здесь же.
    //Сами команды не зависят от TELEGRAM_NOTIFIER: тот флаг управляет только уведомлениями.
    //Все наборы бот ставит за одного стража прав: команда или кнопка, которой нет в карте
    //(telegram/commandAccess.ts), не дойдёт ни до какого обработчика.
    //let, а не const: на него ссылается chatSender выше — см. комментарий там.
    let telegramBot: TelegramBot | undefined = telegramApi
        ? new TelegramBot(telegramApi, [
            accessCommands,
            new ChatListCommands(new ChatDirectoryRepository(pool), chatHistory, access, log.child({component: "access"})),
            new BroadcastCommands(broadcastRepository, broadcastRepository, broadcastRunner, log.child({component: "broadcast"})),
            feedbackCommands,
            serverAdminCommands,
            new ServerAuditCommands(serverAudit, log.child({component: "serverAudit"})),
            new TeamSpeakCommands(teamSpeakClient),
            ...(playerFeature ? [playerFeature.commands] : []),
            new SubscriptionCommands(serverRepository, subscriptionRepository, {
                getSnapshot: () => monitor.getSnapshot(),
                checkServer: checkServerOnce,
            }, () => {
                void syncMonitorServersFromRepository().catch(error => {
                    log.error({error}, "Не удалось пересобрать список опроса после изменения подписок");
                });
            }, new AdminCatalogListing(access, serverAdmin)),
        //child с меткой: строки Telegram отбираются из общего лога одним фильтром (component=telegram).
        ], createAccessGuard(access, log.child({component: "access"}), new CommandJournal(chatHistory, log.child({component: "access"}))),
        log.child({component: "telegram"}), tgProperties.updateTimeoutMs)
        : undefined;

    if (!telegramApi) {
        log.info("TELEGRAM_TOKEN пуст — Telegram отключён целиком: ни команд, ни уведомлений");
    }

    //Единственное место, где решается, что куда отправляется. Выключенный канал не создаётся
    //вовсе, поэтому нотифаерам не нужен ни флаг активности, ни знание о конфигурации.
    const subscriptions: NotificationSubscription[] = [];

    //Статусы серверов — в базу, чтобы рестарт не начинал их с unknown (итерация 22). Не зависит
    //от флагов нотифаеров: это память самого бота, а не канал для людей. Один экземпляр на все три
    //события — состояния у него нет.
    const stateStoreNotifier = new StateStoreNotifier(serverStateRepository);
    subscriptions.push(subscribe("serverOnline", "stateStore", stateStoreNotifier));
    subscriptions.push(subscribe("serverOffline", "stateStore", stateStoreNotifier));
    subscriptions.push(subscribe("serverStateRepublished", "stateStore", stateStoreNotifier));

    if (notifierConfig.log) {
        //Своя дедупликация, не общая с TeamSpeak: журналу интересно изменение ДАННЫХ, поэтому
        //сравнивается его собственная выжимка. Событие приходит после каждого опроса, без обёртки
        //в лог уходила бы строка каждые несколько секунд.
        subscriptions.push(subscribe("serverStateUpdated", "log", new ChangesOnlyNotifier(
            new LogNotifier(log),
            () => "servers",
            event => JSON.stringify(summarizeForLog(event.snapshots)),
        )));
    }

    if (notifierConfig.teamspeak) {
        //Описание канала — табло текущего состояния, а не журнал: пока идёт запись, промежуточные
        //обновления не нужны. Без обёртки они копятся очередью на единственном SSH-соединении.
        //Telegram оборачивать нельзя — там каждое событие самостоятельный факт.
        //Один экземпляр на оба события: обёртка должна склеивать их вместе, иначе периодическая
        //синхронизация и реальное изменение получат по своей очереди доставки.
        const channelBoard = new LatestOnlyNotifier(
            new TeamSpeakChannelNotifier(teamSpeakClient, teamSpeakChannelNames.channels),
            log,
        );

        //Монитор опрашивает всё, на что подписан хоть кто-то, поэтому в событие приезжают и чужие
        //серверы. Табло показывает только список СВОЕГО чата — того, что задан в TELEGRAM_CHANNEL_ID.
        //Фильтр стоит СНАРУЖИ дедупликации намеренно: её ключ считается по snapshots, и попади
        //в него чужие серверы — описание переписывалось бы по чужому поводу (см. SubscribedOnlyNotifier).
        //
        //Владельца нет — табло пустое, а не «показываем всё»: у табло всегда есть чей-то список,
        //и второго смысла у него быть не должно. Пустой набор здесь не особый случай, он получается
        //сам собой: boardServerIds остаётся пустым, если чат не задан.
        const showList = (): ReadonlySet<number> => boardServerIds;

        //Ячейка одна на всё табло: описание пишется во все каналы одинаковым текстом, различать
        //нечего. Ключ — ТЕКСТ описания без отметки времени: вопрос «лезть ли в TeamSpeak»
        //эквивалентен вопросу «изменится ли то, что увидит человек». Отсюда renderBody, а не
        //render: время в ключе меняется каждую секунду и убило бы дедупликацию совсем.
        subscriptions.push(subscribe("serverStateUpdated", "teamspeak", new SubscribedOnlyNotifier(
            new ChangesOnlyNotifier(
                channelBoard,
                () => "channelDescription",
                event => ChannelDescriptionRenderer.renderBody(event.snapshots),
            ),
            showList,
        )));
        //А это — мимо дедупликации, безусловной записью: так откатывается правка описания,
        //сделанная в TeamSpeak руками. О ней мы узнать не можем, поэтому и молчать не имеем права.
        //Фильтр нужен и здесь: без него принудительная публикация раз в минуту рисовала бы
        //полный список, затирая отфильтрованное табло.
        subscriptions.push(subscribe("serverStateRepublished", "teamspeak",
            new SubscribedOnlyNotifier(channelBoard, showList)));

        if (boardChatId === undefined) {
            log.warn("TEAMSPEAK_NOTIFIER включен, но TELEGRAM_CHANNEL_ID не задан числом — у табло нет владельца, описание канала будет пустым");
        }
    }

    if (notifierConfig.telegram && telegramBot) {
        //Отправка принадлежит боту, но start() ей не нужен: sendMessage — обычный HTTP-запрос,
        //long polling нужен только входящим командам (см. TelegramBot).
        const telegramSender = telegramBot.sender;
        //Подписчик, заблокировавший бота, отмечается и выпадает из рассылки (итерация 27).
        const notifySubscriber = sendToSubscriber(
            (chatId, text) => telegramSender.send(chatId, text),
            subscriptionRepository,
            log,
        );

        //Событие про сервер — одно, адресатов у него столько, сколько подписчиков.
        //Рассылка стоит СНАРУЖИ дедупликации, а не внутри: у каждого чата своя память доставок,
        //поэтому отказ одному не заставляет повторять сообщение всем остальным.
        //
        //Внутри — то, что было и раньше, только с адресатом. Канал Telegram это журнал, а не табло,
        //поэтому обёртка обратная TeamSpeak'у: отправляем только при расхождении с последним
        //успешно доставленным статусом этого сервера. Ячейка на каждый сервер, ключ — тип события.
        //Один экземпляр обёртки на ОБА события: подпишешь два разных — у каждой будет своя память,
        //и повтор «is online» после offline не уйдёт никогда. Тип в subject класть по той же причине
        //нельзя. Здесь это обеспечено тем, что notifierFor вызывается один раз на чат.
        const telegramStatusNotifier = new PerSubscriberNotifier<ServerStatusEventType>(
            subscriptionRepository,
            "availability",
            event => event.snapshot.config.id,
            chatId => new ChangesOnlyNotifier(
                //Привязка адресата — здесь, в composition root: нотифаеру по-прежнему нужна одна
                //операция «отправить текст», и про chatId он не знает.
                new TelegramStatusNotifier({send: text => notifySubscriber(chatId, text)}),
                //Предмет — id сервера строкой: так его ждёт StatusDeliveryJournal.
                event => String(event.snapshot.config.id),
                event => event.type,
                //Память доставок из базы: после рестарта уже сказанное не повторяется.
                statusDeliveries.memoryFor(chatId),
            ),
        );

        subscriptions.push(subscribe("serverOnline", "telegram", telegramStatusNotifier));
        subscriptions.push(subscribe("serverOffline", "telegram", telegramStatusNotifier));

        //Отдельный тип подписки: следить за сервером и хотеть знать про каждый конец раунда —
        //разные вещи. Дедупликацией не оборачивается: наблюдатель сигналит один раз на перезапуск,
        //а повтор упавшей доставки через минуту говорил бы «места освободились» тогда,
        //когда сервер уже заполнился.
        subscriptions.push(subscribe("roundFinish", "telegram", new PerSubscriberNotifier<"roundFinish">(
            subscriptionRepository,
            "roundFinish",
            event => event.snapshot.config.id,
            chatId => new RoundFinishNotifier({send: text => notifySubscriber(chatId, text)}),
        )));
    }

    if (notifierConfig.telegram && !telegramApi) {
        log.warn("TELEGRAM_NOTIFIER включен, но TELEGRAM_TOKEN пуст — уведомления в Telegram отключены");
    }

    //Наблюдатель за концом раунда — такой же потребитель «серверы опрошены», как табло TeamSpeak,
    //и одновременно источник нового события. Отсюда кольцо: он подписан на диспетчер и в него же
    //публикует. Разрывается вот этим объектом — он создаётся раньше диспетчера, а вызывается
    //заведомо позже, уже во время работы.
    //Дополнительного опроса не появляется: игроки берутся из того же события, что и у табло.
    const roundFinishPublisher: RoundFinishPublisher = {
        notify: (event): Promise<void> => dispatcher.notify(event),
    };

    subscriptions.push(subscribe("serverStateUpdated", "roundFinish", new RoundFinishWatcher(
        new InMemoryPlayerHistory(roundFinishProperties.windowMs),
        roundFinishPublisher,
        roundFinishProperties,
        () => Date.now(),
        //Конец раунда — основание ждать перезапуска: наблюдатель просит монитор опрашивать часто
        //(с коротким таймаутом, offline с трёх неудач) — после спада игроков и после обрыва A2S
        //на полном сервере. Монитор не знает, что такое раунд, наблюдатель — что такое опрос:
        //их связывает узкий интерфейс DowntimeWatch. Безусловно, от Telegram не зависит.
        monitor,
    )));

    const dispatcher = new NotificationDispatcher(subscriptions, log);

    //Периодическая публикация текущего состояния. Часы держит Scheduler, а не монитор и не нотифаер:
    //у него уже есть пер-задачные таймеры, изоляция исключений и start/stop, а монитор остаётся
    //без зависимости от времени и детерминированным для тестов.
    const stateSync = new StateSync(monitor, dispatcher);
    const stateSyncScheduler = new Scheduler<ScheduledTask>(log);
    stateSyncScheduler.sync([{
        id: "stateSync",
        run: (): Promise<void> => stateSync.publishCurrentState(),
        getNextDelayMs: (): number => stateSyncProperties.intervalMs,
    }]);

    //Свой планировщик, а не общий со stateSync: у тем разные интервалы и разные причины остановки,
    //а Scheduler уже даёт пер-задачные таймеры и изоляцию исключений.
    const playerScheduler = new Scheduler<ScheduledTask>(log);

    if (playerFeature) {
        playerScheduler.sync(playerFeature.tasks);
    }

    //Обход каталога — своим планировщиком: интервал часовой, остановка своя. Первый тик сразу после
    //старта, но серверы, проверенные меньше полуинтервала назад, он пропускает. 0 — только по кнопке.
    const serverAuditScheduler = new Scheduler<ScheduledTask>(log);

    if (serverAuditProperties.intervalMs > 0) {
        serverAuditScheduler.sync([{
            id: "serverAudit",
            run: (): Promise<void> => serverAudit.run(),
            getNextDelayMs: (): number => serverAuditProperties.intervalMs,
        }]);
    }

    monitor.on("stateUpdated", snapshots => {
        void dispatcher.notify({
            type: "serverStateUpdated",
            snapshots,
        });
    });

    monitor.on("serverOnline", snapshot => {
        void dispatcher.notify({
            type: "serverOnline",
            snapshot,
        });
    });

    monitor.on("serverOffline", snapshot => {
        void dispatcher.notify({
            type: "serverOffline",
            snapshot,
        });
    });

    networkWatch.on("lost", event => {
        log.warn({reason: event.reason}, "У мониторинга нет связи — падения серверов не объявляются");
        tellRoot(renderNetworkLost(event), "о связи мониторинга");
    });

    networkWatch.on("restored", event => {
        log.info(
            {lostAt: event.lostAt.toISOString(), downMs: event.at.getTime() - event.lostAt.getTime()},
            "Связь у мониторинга восстановлена",
        );
        tellRoot(renderNetworkRestored(event), "о связи мониторинга");
    });

    // Admin endpoints обновляют runtime-список серверов в мониторе.
    adminWebServer.on("syncMonitorServers", () => {
        void syncMonitorServersFromRepository().catch(error => {
            log.error({error}, "Failed to sync monitor servers");
        });
    });

    adminWebServer.on("forceSyncMonitorServers", () => {
        void forceSyncMonitorServersFromRepository().catch(error => {
            log.error({error}, "Failed to force sync monitor servers");
        });
    });

    //Сообщения самому боту, не подписчикам: потеря связи у мониторинга (статусы на это время
    //заморожены), молчащий сервер каталога. Функция, а не константа: ей пользуется обход каталога,
    //собранный выше.
    function tellRoot(text: string, about: string): void {
        const sender = telegramBot?.sender;

        for (const chatId of sender ? tgProperties.rootChatIds : []) {
            void sender!.send(chatId, text).catch(error => {
                log.warn({error, chatId}, `Не удалось сообщить root ${about}`);
            });
        }
    }

    //Прочитать строки и собрать из них доменные конфиги — два разных шага, и сшиты они здесь.
    //Репозиторий отдаёт только то, что лежит в хранилище; правила «кто главный» и «кого
    //опрашивать нечем» применяет buildMonitorConfigs, а логирует их результат composition root:
    //сама сборка чистая и про логи не знает.
    async function loadMonitorConfigs(): Promise<ServerMonitorConfig[]> {
        const {configs, notices} = buildMonitorConfigs(await serverRepository.findMonitored());

        notices.forEach(logBuildNotice);

        return configs;
    }

    //Разовая проверка сервера по кнопке в боте. Тот же путь, что у списка опроса — прочитать
    //строку, собрать конфиг доменным правилом, — но для одного сервера, без условия на подписку
    //и без probe: ответ уходит тому, кто нажал, и больше никуда. Предупреждения сборки
    //(«нет источников») логируются так же, как при полной пересборке.
    async function checkServerOnce(serverId: number): Promise<ServerPollResult | undefined> {
        const stored = await serverRepository.findStoredById(serverId);

        if (!stored) {
            return undefined;
        }

        const {configs, notices} = buildMonitorConfigs([stored]);

        notices.forEach(logBuildNotice);

        const [config] = configs;

        return config ? monitor.checkOnce(config) : undefined;
    }

    //Список табло перечитывается тем же вызовом, что и список опроса: подписка меняет оба сразу,
    //и второго механизма обновления заводить незачем. В памяти он держится потому, что
    //serverStateUpdated приходит после каждого опроса каждого сервера — запрос в БД на событие
    //означал бы десятки запросов в секунду.
    async function loadBoardServerIds(): Promise<void> {
        if (boardChatId === undefined) {
            return;
        }

        boardServerIds = new Set(await subscriptionRepository.findSubscribedServerIds(boardChatId));
    }

    async function syncMonitorServersFromRepository(): Promise<void> {
        await loadBoardServerIds();
        monitor.syncServers(await loadMonitorConfigs());
    }

    async function forceSyncMonitorServersFromRepository(): Promise<void> {
        await loadBoardServerIds();
        monitor.forceSync(await loadMonitorConfigs());
    }

    const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
        console.log(signal)
        monitor.stop();
        stateSyncScheduler.stop();
        playerScheduler.stop();
        serverAuditScheduler.stop();
        if (telegramBot) {
            await telegramBot.stop();
        }
        void await teamSpeakConnection.close();
        void await adminWebServer.stop();
        void await pool.end();
        process.exit(0);
    };

    process.once("SIGTERM", signal => {
        void shutdown(signal).catch(error => {
            log.error({error}, "Shutdown failed");
            process.exit(1);
        })
    });
    process.once("SIGINT", signal => {
        void shutdown(signal).catch(error => {
            log.error({error}, "Shutdown failed");
            process.exit(1);
        })
    });

    //Память — до первой синхронизации: восстановленные статусы забирают probe при создании,
    //а память доставок раздаётся чатам при первом событии. В том же повторе, что и чтение серверов:
    //база могла ещё не подняться. Повтор восстанавливает заново — это безвредно.
    async function restoreMemory(): Promise<StartupReport> {
        const now = new Date();
        const saved = await serverStateRepository.loadStates();
        const restored = restorableStates(saved, now, stateSyncProperties.restoreMaxAgeMs);
        monitor.restoreStates(restored);
        const deliveries = await statusDeliveries.load();
        //Рассылка, оборванная рестартом, сама не продолжится: честно помечаем прерванной.
        const interrupted = await broadcastRepository.interruptUnfinished();

        if (interrupted > 0) {
            log.warn({interrupted}, "Рассылки прерваны перезапуском — недоставленным они уже не уйдут");
        }

        log.info(
            {savedStates: saved.length, restoredStates: restored.size, deliveries},
            "Память статусов и уведомлений восстановлена",
        );

        return {
            version: buildProperties.version,
            now,
            lastConfirmedAt: lastConfirmedAt(saved),
            savedStates: saved.length,
            restoredStates: restored.size,
            restoreMaxAgeMs: stateSyncProperties.restoreMaxAgeMs,
            deliveries,
        };
    }

    let startupReport: StartupReport | undefined;

    void await retry(async () => {
        startupReport = await restoreMemory();
        await syncMonitorServersFromRepository();
    }, {
        ...startupDbRetry,
        onRetry: (error, attempt, nextDelayMs) => {
            log.warn(
                {error, attempt, nextDelayMs},
                "Не удалось прочитать серверы из БД, повторяю",
            );
        },
    });
    void await adminWebServer.start();
    void monitor.start();
    //Первый тик уходит сразу (Scheduler планирует задачи с нулевой задержкой): описание канала
    //приводится в соответствие с реальностью не дожидаясь первого изменения состояния. Цена —
    //сразу после рестарта в описании на один интервал опроса появятся статусы unknown.
    stateSyncScheduler.start();
    //Лента событий стартует вместе с остальным: курсор в БД, поэтому пропущенное за время простоя
    //догонится само.
    playerScheduler.start();
    serverAuditScheduler.start();
    telegramBot?.start();
    //Root узнаёт о рестарте: версия, сколько бот не работал, восстановились ли статусы. Подписчикам
    //не пишем — для них рестарт теперь незаметен. sendMessage от long polling не зависит.
    if (telegramBot && tgProperties.startupNotice && startupReport) {
        const notice = renderStartupNotice(startupReport);
        const sender = telegramBot.sender;

        for (const chatId of tgProperties.rootChatIds) {
            void sender.send(chatId, notice).catch(error => {
                log.warn({error, chatId}, "Не удалось отправить сообщение о запуске");
            });
        }
    }
    //Персональные меню — после запуска: это сетевые вызовы, и от них ничего не зависит.
    if (telegramBot) {
        void accessCommands.publishMenus().catch(error => {
            log.warn({error}, "Не удалось опубликовать персональные меню команд");
        });
    }
}

try {
    await main();
} catch (error) {
    log.fatal({error}, "Не удалось запустить приложение");
    process.exit(1);
}
