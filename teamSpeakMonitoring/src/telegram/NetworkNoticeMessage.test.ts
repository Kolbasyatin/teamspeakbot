import test from "node:test";
import assert from "node:assert/strict";
import {renderNetworkLost, renderNetworkRestored} from "./NetworkNoticeMessage.js";

test("потеря связи: время по Москве и причина, экранированная", () => {
    const text = renderNetworkLost({at: new Date("2026-11-29T09:00:05Z"), reason: "хост <a> молчит"});

    assert.match(text, /12:00:05 МСК/);
    assert.match(text, /хост &lt;a&gt; молчит/);
    assert.match(text, /не объявляются/);
});

test("восстановление: сколько не было связи", () => {
    const text = renderNetworkRestored({
        lostAt: new Date("2026-11-29T09:00:00Z"),
        at: new Date("2026-11-29T09:05:00Z"),
    });

    assert.match(text, /5 мин/);
});
