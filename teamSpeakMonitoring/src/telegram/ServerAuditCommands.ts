import type {Composer, Context} from "grammy";
import type {BotCommand} from "grammy/types";
import type {Logger} from "pino";
import type {AuditReport} from "../servers/ServerAudit.js";
import type {BotCommands} from "./TelegramBot.js";
import {AUDIT_RUN, renderAuditReport} from "./ServerAuditMessage.js";

//Боту от обхода нужно два действия: показать, что известно, и проверить сейчас.
export interface ServerAuditView {
    report(): Promise<AuditReport>;
    run(force: boolean): Promise<void>;
}

//Обход каталога (итерация 28): /actual — какие серверы каталога не отвечают сейчас.
export class ServerAuditCommands implements BotCommands {
    public constructor(
        private readonly audit: ServerAuditView,
        private readonly logger: Logger,
        private readonly now: () => Date = () => new Date(),
    ) {
    }

    public register(bot: Composer<Context>): void {
        bot.command("actual", async ctx => {
            const {text, keyboard} = renderAuditReport(await this.audit.report(), this.now());

            await ctx.reply(text, {parse_mode: "HTML", reply_markup: keyboard});
        });

        bot.callbackQuery(AUDIT_RUN, async ctx => {
            await ctx.answerCallbackQuery({text: "Проверяю все серверы…"});
            await this.audit.run(true);

            const {text, keyboard} = renderAuditReport(await this.audit.report(), this.now());

            //Текст мог не измениться — тогда Telegram отвечает отказом, это не ошибка.
            await ctx.editMessageText(text, {parse_mode: "HTML", reply_markup: keyboard})
                .catch((error: unknown) => {
                    this.logger.debug({error}, "Не удалось обновить отчёт обхода");
                });
        });
    }

    public describe(): BotCommand[] {
        return [
            {command: "actual", description: "какие серверы каталога не отвечают"},
        ];
    }
}
