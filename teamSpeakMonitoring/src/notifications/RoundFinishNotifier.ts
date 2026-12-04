import type {Notifier, NotificationEventOf} from "./events.js";
import {escapeHtml} from "../telegram/escapeHtml.js";

//Одна операция, как и у TelegramStatusNotifier: адресата подставляет composition root.
export interface MessageSender {
    send(text: string): Promise<void>;
}

//Текст сигнала о конце раунда. Отдельный класс от TelegramStatusNotifier, потому что это другая
//логика доставки: там переходы статуса и своя дедупликация, здесь однократный факт.
//
//Дедупликацией НЕ оборачивается намеренно. Во-первых, повторов не бывает — наблюдатель сигналит
//один раз на перезапуск. Во-вторых, сигнал ценен минуту-две: повторить упавшую доставку через
//минуту значит сказать «места освободились» тогда, когда сервер уже заполнился снова.
export class RoundFinishNotifier implements Notifier<"roundFinish"> {
    constructor(private readonly sender: MessageSender) {
    }

    //Сообщение приходит, когда перезапуск уже подтверждён: сервер вернётся пустым через десятки секунд.
    public async notify(event: NotificationEventOf<"roundFinish">): Promise<void> {
        await this.sender.send([
            `🔄 <b>${escapeHtml(event.snapshot.config.name)}</b>`,
            `Раунд закончен, (было ${event.playersBefore} бездельников).`,
            "Самое время начать ебланить.",
        ].join("\n"));
    }
}
