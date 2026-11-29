import {escapeHtml} from "./escapeHtml.js";
import {formatDuration} from "./StartupNoticeMessage.js";
import type {NetworkLostEvent, NetworkRestoredEvent} from "../monitoring/NetworkWatch.js";

//Сообщения root о связи у самого мониторинга (NetworkWatch). Чистые функции.
//Подписчикам не пишем: для них потеря связи у нас должна быть незаметна — статусы заморожены.
//Доставка возможна и без прямой сети: Telegram ходит через прокси.

const TIME = new Intl.DateTimeFormat("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: "Europe/Moscow",
});

export function renderNetworkLost(event: NetworkLostEvent): string {
    return [
        `⚠️ У мониторинга нет связи с ${TIME.format(event.at)} МСК`,
        escapeHtml(event.reason),
        "Падения серверов не объявляются, пока связь не вернётся.",
    ].join("\n");
}

export function renderNetworkRestored(event: NetworkRestoredEvent): string {
    const durationMs = event.at.getTime() - event.lostAt.getTime();

    return `✅ Связь у мониторинга восстановлена. Не было ≈ ${formatDuration(durationMs)}.`;
}
