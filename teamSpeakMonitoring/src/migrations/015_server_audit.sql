-- Обход каталога (итерация 28): отвечает ли каждый включённый сервер, сколько уже молчит, сказали ли
-- об этом администратору. Ячейка на сервер, а не журнал: каждый обход перезаписывает строку, поэтому
-- /actual показывает только то, что неправда сейчас, и залипать в нём нечему. Удалённый сервер
-- уносит строку каскадом.
--
-- sources_fingerprint — отпечаток источников опроса на момент проверки. Правка адреса меняет его,
-- и старая неудача к новому конфигу больше не относится: отсчёт начинается заново.
-- failing_since NULL — сервер отвечал на последней проверке.
-- alerted_at — когда root сказано, что сервер молчит; NULL — не сказано. Сбрасывается ответом.
-- reported_name — как сервер назвал себя по A2S в последний раз: смена имени — признак того, что
-- на адресе уже другой сервер.
CREATE TABLE IF NOT EXISTS server_audit_state
(
    server_id           bigint unsigned not null
        primary key,
    sources_fingerprint varchar(64)     not null,
    checked_at          timestamp(3)    not null,
    failing_since       timestamp(3)    null,
    failed_checks       int unsigned    not null default 0,
    last_ok_at          timestamp(3)    null,
    alerted_at          timestamp(3)    null,
    reported_name       varchar(255)    null,
    constraint fk_server_audit_state_server
        foreign key (server_id) references monitored_servers (id)
            on delete cascade
);
