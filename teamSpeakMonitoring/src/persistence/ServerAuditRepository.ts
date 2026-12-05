import {type Pool} from "mariadb";
import type {AuditState, ServerAuditStore} from "../servers/ServerAudit.js";

type AuditRow = {
    serverId: number | bigint;
    fingerprint: string;
    checkedAt: Date;
    failingSince: Date | null;
    failedChecks: number | bigint;
    lastOkAt: Date | null;
    alertedAt: Date | null;
    reportedName: string | null;
};

//Состояние обхода каталога (итерация 28, миграция 015). Только хранение: что из него следует,
//решает servers/ServerAudit.
export class ServerAuditRepository implements ServerAuditStore {
    public constructor(private readonly pool: Pool) {
    }

    public async loadStates(): Promise<AuditState[]> {
        const rows = await this.pool.query<AuditRow[]>(
            `
                SELECT server_id           AS serverId,
                       sources_fingerprint AS fingerprint,
                       checked_at          AS checkedAt,
                       failing_since       AS failingSince,
                       failed_checks       AS failedChecks,
                       last_ok_at          AS lastOkAt,
                       alerted_at          AS alertedAt,
                       reported_name       AS reportedName
                FROM server_audit_state
            `,
        );

        return rows.map(row => ({
            serverId: Number(row.serverId),
            fingerprint: row.fingerprint,
            checkedAt: row.checkedAt,
            failingSince: row.failingSince ?? undefined,
            failedChecks: Number(row.failedChecks),
            lastOkAt: row.lastOkAt ?? undefined,
            alertedAt: row.alertedAt ?? undefined,
            reportedName: row.reportedName ?? undefined,
        }));
    }

    //Через SELECT из monitored_servers: сервер, удалённый между проверкой и записью, иначе уронил бы
    //запись внешним ключом — а так она просто не вставится. Имя обрезается под колонку.
    public async saveState(state: AuditState): Promise<void> {
        await this.pool.query(
            `
                INSERT INTO server_audit_state (server_id, sources_fingerprint, checked_at, failing_since,
                                                failed_checks, last_ok_at, alerted_at, reported_name)
                SELECT ?, ?, ?, ?, ?, ?, ?, ?
                FROM monitored_servers
                WHERE id = ?
                ON DUPLICATE KEY UPDATE sources_fingerprint = VALUES(sources_fingerprint),
                                        checked_at          = VALUES(checked_at),
                                        failing_since       = VALUES(failing_since),
                                        failed_checks       = VALUES(failed_checks),
                                        last_ok_at          = VALUES(last_ok_at),
                                        alerted_at          = VALUES(alerted_at),
                                        reported_name       = VALUES(reported_name)
            `,
            [
                state.serverId,
                state.fingerprint,
                state.checkedAt,
                state.failingSince ?? null,
                state.failedChecks,
                state.lastOkAt ?? null,
                state.alertedAt ?? null,
                state.reportedName?.slice(0, 255) ?? null,
                state.serverId,
            ],
        );
    }
}
