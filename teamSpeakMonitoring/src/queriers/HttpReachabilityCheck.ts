import type {ReachabilityCheck} from "../monitoring/NetworkWatch.js";

//Контрольная точка связи: доходит ли HTTP-запрос до внешнего адреса. Любой ответ, с любым кодом,
//значит «да» — нам важна сеть, а не то, что адрес о нас думает (каталог Bohemia на HEAD отвечает
//400, и это нормально). «Нет» — только когда ответа не было: таймаут, отказ соединения, DNS.
export class HttpReachabilityCheck implements ReachabilityCheck {
    public readonly target: string;

    constructor(
        private readonly url: string,
        private readonly timeoutMs: number,
    ) {
        this.target = hostOf(url);
    }

    public async isReachable(): Promise<boolean> {
        try {
            const response = await fetch(this.url, {
                method: "HEAD",
                signal: AbortSignal.timeout(this.timeoutMs),
            });

            //Тело не нужно; освобождаем соединение сразу.
            await response.body?.cancel();

            return true;
        } catch {
            return false;
        }
    }
}

function hostOf(url: string): string {
    try {
        return new URL(url).host;
    } catch {
        return url;
    }
}
