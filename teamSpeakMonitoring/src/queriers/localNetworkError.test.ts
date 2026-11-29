import test from "node:test";
import assert from "node:assert/strict";
import {describeQueryError, localNetworkErrorCode} from "./localNetworkError.js";

function osError(code: string): Error {
    return Object.assign(new Error(`send ${code}`), {code});
}

test("UDP: код ОС прямо в ошибке", () => {
    assert.equal(localNetworkErrorCode(osError("ENETUNREACH")), "ENETUNREACH");
    assert.equal(localNetworkErrorCode(osError("EADDRNOTAVAIL")), "EADDRNOTAVAIL");
});

test("fetch: код ОС в cause, снаружи TypeError", () => {
    const error = new TypeError("fetch failed", {cause: osError("ENETUNREACH")});

    assert.equal(localNetworkErrorCode(error), "ENETUNREACH");
    assert.equal(describeQueryError(error), "ENETUNREACH");
});

test("то, что бывает и про сервер, локальным не считается", () => {
    assert.equal(localNetworkErrorCode(osError("EHOSTUNREACH")), undefined);
    assert.equal(localNetworkErrorCode(osError("ECONNREFUSED")), undefined);
    assert.equal(localNetworkErrorCode(Object.assign(new Error("No response"), {name: "TimeoutError"})), undefined);
    assert.equal(localNetworkErrorCode("строка"), undefined);
});

test("описание ошибки без кода — имя и текст", () => {
    const timeout = new Error("No response within 5000ms");
    timeout.name = "TimeoutError";

    assert.equal(describeQueryError(timeout), "TimeoutError: No response within 5000ms");
});
