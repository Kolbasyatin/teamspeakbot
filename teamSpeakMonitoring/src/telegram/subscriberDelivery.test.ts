import test from "node:test";
import assert from "node:assert/strict";
import {GrammyError} from "grammy";
import pino from "pino";
import {sendToSubscriber} from "./subscriberDelivery.js";

const silentLogger = pino({level: "silent"});

function apiError(code: number, description: string): GrammyError {
    return new GrammyError(
        `Call to 'sendMessage' failed! (${code}: ${description})`,
        {ok: false, error_code: code, description},
        "sendMessage",
        {},
    );
}

function setup(failure?: unknown): {send: (chatId: number, text: string) => Promise<void>; blocked: number[]} {
    const blocked: number[] = [];
    const send = sendToSubscriber(
        async () => {
            if (failure) {
                throw failure;
            }
        },
        {markChatBlocked: async chatId => {
            blocked.push(chatId);
        }},
        silentLogger,
    );

    return {send, blocked};
}

test("бот заблокирован — чат отмечается, ошибка идёт дальше", async () => {
    const failure = apiError(403, "Forbidden: bot was blocked by the user");
    const {send, blocked} = setup(failure);

    await assert.rejects(send(42, "текст"), failure);
    assert.deepEqual(blocked, [42]);
});

test("разовый сбой — чат не отмечается", async () => {
    const {send, blocked} = setup(apiError(429, "Too Many Requests"));

    await assert.rejects(send(42, "текст"));
    assert.deepEqual(blocked, []);
});

test("доставлено — ничего не отмечается", async () => {
    const {send, blocked} = setup();

    await send(42, "текст");
    assert.deepEqual(blocked, []);
});
