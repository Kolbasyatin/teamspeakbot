import {InlineKeyboard} from "grammy";
import type {AuditAlert, AuditReport, AuditServer} from "../servers/ServerAudit.js";
import {escapeHtml} from "./escapeHtml.js";
import {formatDuration} from "./StartupNoticeMessage.js";

//Тексты обхода каталога (итерация 28): /actual и сообщения root. Чистые функции, момент времени —
//параметром.

export const AUDIT_RUN = "au:run";

const TIME = new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Moscow",
});

export function renderAuditReport(report: AuditReport, now: Date): {text: string; keyboard: InlineKeyboard} {
    const lines: string[] = [];

    if (report.failing.length === 0) {
        lines.push(report.total === 0
            ? "В каталоге нет включённых серверов с источниками."
            : `✅ Отвечают все проверенные: ${report.total - report.unchecked} из ${report.total}.`);
    } else {
        lines.push(`<b>Не отвечают: ${report.failing.length} из ${report.total}</b>`, "");

        for (const item of report.failing) {
            lines.push(
                `🔴 ${serverLine(item.server)}`,
                `    молчит ${formatDuration(now.getTime() - item.failingSince.getTime())}`
                + ` (проверок подряд: ${item.failedChecks}) · `
                + (item.lastOkAt ? `отвечал ${TIME.format(item.lastOkAt)}` : "ни разу не ответил"),
                `    <code>/server ${item.server.id}</code>`,
            );
        }

        lines.push("", "Сменился адрес — поправьте сервер и его источники; ответит — пропадёт отсюда сам.");
    }

    if (report.unchecked > 0) {
        lines.push(`Ещё не проверены: ${report.unchecked} (новые или поправленные).`);
    }

    if (report.networkDown) {
        lines.push("⚠️ Последний обход не засчитан: не было связи у самого мониторинга.");
    }

    lines.push(report.lastCheckedAt
        ? `Последняя проверка: ${TIME.format(report.lastCheckedAt)} МСК.`
        : "Проверок ещё не было.");

    return {
        text: lines.join("\n"),
        keyboard: new InlineKeyboard().text("🔄 Проверить сейчас", AUDIT_RUN),
    };
}

export function renderAuditAlert(alert: AuditAlert, now: Date): string {
    switch (alert.kind) {
        case "silent":
            return [
                `🔴 ${serverLine(alert.server)} не отвечает ${formatDuration(now.getTime() - alert.failingSince.getTime())}.`,
                alert.lastOkAt
                    ? `Последний раз отвечал ${TIME.format(alert.lastOkAt)} МСК.`
                    : "С текущими источниками не ответил ни разу.",
                "Возможно, сменился адрес. Карточка: " + `<code>/server ${alert.server.id}</code>`,
                "Все молчащие — /actual",
            ].join("\n");
        case "answering":
            return `✅ ${serverLine(alert.server)} снова отвечает. Молчал ${formatDuration(now.getTime() - alert.failingSince.getTime())}.`;
        case "renamed":
            return [
                `⚠️ ${serverLine(alert.server)}: по адресу отвечает сервер с другим именем.`,
                `Было: ${escapeHtml(alert.from)}`,
                `Стало: ${escapeHtml(alert.to)}`,
                "Если это не переименование, а другой сервер, адрес нужно поправить: " + `<code>/server ${alert.server.id}</code>`,
            ].join("\n");
        default: {
            const unhandled: never = alert;

            return String(unhandled);
        }
    }
}

function serverLine(server: AuditServer): string {
    return `<b>#${server.id} ${escapeHtml(server.name)}</b> <code>${escapeHtml(server.gameAddress)}</code>`;
}
