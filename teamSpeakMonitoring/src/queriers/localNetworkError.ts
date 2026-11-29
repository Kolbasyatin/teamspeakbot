//Коды ошибок ОС, при которых запрос не покинул нашу машину: нет маршрута, нет адреса, отказ
//локального файрвола, временный отказ своего DNS-резолвера. Проверено руками в сетевом namespace
//без сети: UDP-отправка A2S падает ENETUNREACH за миллисекунды, а не таймаутом.
//
//EHOSTUNREACH сюда не входит намеренно: его же даёт ICMP «host unreachable» от чужого
//маршрутизатора, то есть он бывает и про сервер. Такую неудачу разберёт проверка связи.
const LOCAL_CODES = new Set([
    "ENETUNREACH",
    "ENETDOWN",
    "EADDRNOTAVAIL",
    "ENOBUFS",
    "EPERM",
    "EAI_AGAIN",
]);

//Код у UDP лежит в самой ошибке, у fetch (undici) — в cause: снаружи там TypeError("fetch failed").
export function localNetworkErrorCode(error: unknown): string | undefined {
    for (const candidate of [error, causeOf(error)]) {
        const code = codeOf(candidate);

        if (code !== undefined && LOCAL_CODES.has(code)) {
            return code;
        }
    }

    return undefined;
}

//Короткое описание ошибки для лога: код ОС, если есть, иначе имя (TimeoutError у A2S).
export function describeQueryError(error: unknown): string {
    const code = codeOf(error) ?? codeOf(causeOf(error));

    if (code !== undefined) {
        return code;
    }

    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function causeOf(error: unknown): unknown {
    return error instanceof Error ? error.cause : undefined;
}

function codeOf(error: unknown): string | undefined {
    if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
        return error.code;
    }

    return undefined;
}
