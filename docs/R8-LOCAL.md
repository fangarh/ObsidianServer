# R8. Проверка локального Git-кандидата

Кандидат продолжает проверенную историю R6. Состав включает каталог скиллов R7 и миграцию 021, исправление запросов прав в Edge и инструкции закрытого контура, уточнённые по результатам восстановления R8. [Состав Git-дерева](../tools/r5-source/files.txt) · [Инструкция R7](R7-SKILLS.md) · [Закрытый контур](../deploy/r5-closed/README.md)

Локальная приёмка R8 подтвердила восстановление текущей базы, перенос копии заметки BookReader и подключение второго проекта. Отдельный прогон R8.3 использовал замороженный выпуск R5.5 `3bd14f4a386fdc07a982a0455d979ad19382d78e`. Квитанции, рабочие данные и журналы этих прогонов хранятся в исходной локальной среде.

## Исходники и сборка

В чистом checkout зафиксируйте полный SHA, запустите `git fsck --full --strict` и `node tools/r5-source/check.mjs`. Установите зависимости в корне, `tools/r0-identity`, `apps/server`, `apps/worker` и `apps/web` через `npm ci`. Запустите `typecheck` в каждом из этих каталогов, затем `npm --prefix apps/web run build`. Для установки из подготовленного кэша используется `npm ci --offline --no-audit --no-fund`.

Для контейнерных сборок нужны rootless Docker, локальные образы `node:24.18.0-bookworm` и `postgres:19.0-bookworm` и кэш npm с пакетами Linux amd64 из lock-файлов. Задайте `npm_cache` как абсолютный путь к каталогу, содержащему `_cacache`.

```bash
revision=$(git rev-parse HEAD)
export R1_SERVER_IMAGE="obsidian-r8-verify-server:$revision"
export R1_TOOLS_IMAGE="obsidian-r8-verify-tools:$revision"
export R12_GATEWAY_IMAGE="obsidian-r8-verify-gateway:$revision"
docker buildx build --network=none --pull=false --load \
  --build-context "npm-cache=$npm_cache" \
  -f tools/r1-docker/Server.Dockerfile -t "$R1_SERVER_IMAGE" .
docker buildx build --network=none --pull=false --load \
  --build-context "npm-cache=$npm_cache" \
  -f tools/r1-docker/Tools.Dockerfile -t "$R1_TOOLS_IMAGE" .
docker buildx build --network=none --pull=false --load \
  --build-context "web-npm-cache=$npm_cache" --build-context gateway-source=tools/r1-docker \
  -f tools/r1-docker/Web.Dockerfile -t "$R12_GATEWAY_IMAGE" apps/web
docker buildx build --network=none --pull=false --load \
  --build-context "npm-cache=$npm_cache" --build-arg NODE_IMAGE=node:24.18.0-bookworm \
  -f deploy/r5-closed/Worker.Dockerfile -t "obsidian-r8-verify-worker:$revision" .
```

## Compose и Edge

Выберите два свободных loopback-порта `R1_API_PORT` и `R1_OIDC_PORT` и свободную подсеть `R1_SUBNET`. Выберите каталог доказательств вне checkout и задайте его путь в `evidence`. Используйте одноразовые реквизиты `R1_FIXTURE_DB_PASSWORD` и `R1_FIXTURE_OIDC_SECRET`, состоящие из шестнадцатеричных цифр.

```bash
export R1_PROJECT="obsidian-r8-verify-$(date -u +%s)"
export R1_API_PORT R1_OIDC_PORT R1_SUBNET
export R1_FIXTURE_DB_PASSWORD="$(openssl rand -hex 24)"
export R1_FIXTURE_OIDC_SECRET="$(openssl rand -hex 32)"
export R1_FIXTURE_DATABASE_URL="postgresql://obsidian_r1:${R1_FIXTURE_DB_PASSWORD}@postgres:5432/obsidian_r1"
export R2_CHECK_PROJECT_PAGE_ACCESS=true
r8() {
  docker compose --env-file /dev/null -p "$R1_PROJECT" \
    -f tools/r1-docker/compose.yaml -f tools/r1-docker/compose.web.yaml "$@"
}
r8 up --no-build --pull never --wait --wait-timeout 60
r8 logs --no-color migrate
r8 run --rm --no-deps -T migrate
r8 exec -T postgres psql -U obsidian_r1 -d obsidian_r1 -At \
  -c 'SELECT version, name, checksum FROM schema_migrations ORDER BY version;'
r8 cp gateway:/r1-ca/ca.pem "$evidence/fixture-ca.pem"
r8 cp gateway:/r1-tls/server.pem "$evidence/fixture-cert.pem"
curl --disable --noproxy '*' -fsS --cacert "$evidence/fixture-ca.pem" \
  "https://127.0.0.1:$R1_API_PORT/health/ready"
python3 tools/r1-docker/check.py --web --seed-web
```

Первый запуск применяет миграции 001–021. Повтор подтверждает актуальность схемы. Сценарий `--seed-web` создаёт три синтетических проекта, проверяет OIDC, HTML оболочку, статические файлы и одинаковый HTTP 404 для скрытого и отсутствующего проекта.

На хосте с Microsoft Edge и Playwright 1.65.2 укажите полный путь к `playwright-core/index.mjs` в `$playwright`. Используйте тот же порт приложения, порт издателя и скопированный публичный сертификат. Укажите полный путь к `fixture-ca.pem` в `$fixtureCa`, чтобы Node.js мог проверить TLS при перехвате запросов Playwright.

```powershell
node apps/web/test/project-navigation.browser.mjs $appOrigin $issuerOrigin `
  $playwright $fixtureCert $evidenceDirectory
$env:NODE_EXTRA_CA_CERTS = $fixtureCa
node tools/r8/navigation-races.browser.mjs $appOrigin $issuerOrigin `
  $playwright $fixtureCert $evidenceDirectory
```

Для 1440 × 900 и 390 × 844 должны появиться две строки `R12_NAV_OK` и две строки `R8_RACE_PASS`. Сценарии проверяют прямые ссылки, историю в одной вкладке, сохранение черновика и версии, ноль запросов прав для обоих вариантов HTTP 404 и отмену запросов при смене контекста. По завершении выполните `r8 down --volumes` для созданного одноразового Compose-проекта.

## Согласование выпуска

Целевая приёмка R0 и R8 требует согласованной площадки, нагрузочных замеров, проверки восстановления и переноса на утверждённых данных. Для публикации R5.0 отдельно согласуются полный SHA, репозиторий и точная ветка или тег. [Роадмап](ROADMAP.md#r8) · [Среда первой поставки](Decisions/0004-first-environment.md)
