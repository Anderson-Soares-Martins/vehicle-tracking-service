# Diagnósticos da Fase 4

Execuções e leituras feitas para entender um resultado. Nenhuma entra nas medianas.

| Arquivo | O que é |
| --- | --- |
| `listen-queue-counters.txt` | `ListenOverflows` da api antes e depois de um pico de volta do túnel, com o comando, mais o `somaxconn` do container. É a evidência da fila de conexões cheia no `ingest-spike` e no breakpoint |
| `ingest-spike-diag-20261213T081511.json` | o pico dessa leitura. Rodou sem zerar o estado, logo depois do breakpoint r2, então as 436 duplicatas são reais: as chaves de deduplicação do breakpoint ainda estavam no Redis. 299.564 aceitas, iguais na api e no Postgres |
| `restart-ip-probe.log` | 12 restarts seguidos da api, do worker e do gateway, com o IP de cada um antes e depois, e o papel que o Prometheus leu em cada alvo. A api e o gateway trocaram de IP em 4 dos 12, e o Prometheus leu o papel certo em todos |
