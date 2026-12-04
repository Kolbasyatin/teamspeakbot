import {GrammyError} from "grammy";
import type {Logger} from "pino";
import {isPermanentRefusal} from "./TelegramBroadcastSender.js";

//Куда записать, что чат недоступен насовсем. Реализует SubscriptionRepository.
export interface BlockedChatStore {
    markChatBlocked(chatId: number): Promise<void>;
}

//Отправка уведомления подписчику с разбором отказа (итерация 27). Чат заблокировал бота (403) или
//его больше нет — отмечаем, и рассылка перестаёт его выбирать. Без этого повтор статусов
//(StateSync) стучался к нему раз в минуту бесконечно: доставка не запоминалась, расхождение оставалось.
//Ошибка пробрасывается дальше в любом случае: доставки не было, и дедупликация не должна
//считать её состоявшейся.
export function sendToSubscriber(
    send: (chatId: number, text: string) => Promise<void>,
    store: BlockedChatStore,
    logger: Logger,
): (chatId: number, text: string) => Promise<void> {
    return async (chatId, text) => {
        try {
            await send(chatId, text);
        } catch (error) {
            if (error instanceof GrammyError && isPermanentRefusal(error)) {
                logger.info({chatId, error: error.description}, "Чат недоступен насовсем — уведомления ему больше не шлём");
                await store.markChatBlocked(chatId).catch((markError: unknown) => {
                    logger.warn({chatId, error: markError}, "Не удалось отметить чат недоступным");
                });
            }

            throw error;
        }
    };
}
