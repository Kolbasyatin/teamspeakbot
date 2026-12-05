import test from "node:test";
import assert from "node:assert/strict";
import {renderAuditAlert, renderAuditReport} from "./ServerAuditMessage.js";

const HOUR = 3_600_000;
const now = new Date("2026-12-05T12:00:00Z");
const server = {id: 2, name: "#2 <ARMA>", gameAddress: "37.48.253.91:2002"};

test("/actual: молчащие с длительностью и карточкой, имя экранировано", () => {
    const {text, keyboard} = renderAuditReport({
        total: 10,
        failing: [{server, failingSince: new Date(now.getTime() - 3 * HOUR), failedChecks: 4, lastOkAt: undefined}],
        unchecked: 1,
        lastCheckedAt: new Date(now.getTime() - 10 * 60_000),
        networkDown: false,
    }, now);

    assert.match(text, /Не отвечают: 1 из 10/);
    assert.match(text, /#2 &lt;ARMA&gt;/);
    assert.match(text, /молчит 3 ч 0 мин \(проверок подряд: 4\) · ни разу не ответил/);
    assert.match(text, /<code>\/server 2<\/code>/);
    assert.match(text, /Ещё не проверены: 1/);
    assert.match(text, /Последняя проверка: 05\.12, 14:50 МСК/);
    assert.equal(keyboard.inline_keyboard[0]?.[0]?.text, "🔄 Проверить сейчас");
});

test("/actual: все отвечают; связи не было — сказано", () => {
    const {text} = renderAuditReport({total: 5, failing: [], unchecked: 0, lastCheckedAt: undefined, networkDown: true}, now);

    assert.match(text, /Отвечают все проверенные: 5 из 5/);
    assert.match(text, /не было связи/);
    assert.match(text, /Проверок ещё не было/);
});

test("сообщения root: молчит, снова отвечает, другое имя", () => {
    assert.match(
        renderAuditAlert({kind: "silent", server, failingSince: new Date(now.getTime() - 2 * HOUR), lastOkAt: new Date(now.getTime() - 2 * HOUR)}, now),
        /не отвечает 2 ч 0 мин\.\nПоследний раз отвечал 05\.12, 13:00 МСК\.\nВозможно, сменился адрес/,
    );
    assert.match(
        renderAuditAlert({kind: "answering", server, failingSince: new Date(now.getTime() - 3 * HOUR)}, now),
        /снова отвечает\. Молчал 3 ч 0 мин/,
    );
    assert.match(
        renderAuditAlert({kind: "renamed", server, from: "[RU] #2", to: "<Чужой>"}, now),
        /Было: \[RU\] #2\nСтало: &lt;Чужой&gt;/,
    );
});
