# Локальный исходный состав R5.0

Команды и номера миграций на этой странице относятся к исходному выпуску R5.0. Для текущей ветки используйте [инструкцию кандидата R8](R8-LOCAL.md).

Кандидат ObsidianServer содержит сервер, веб-клиент, worker для ссылок на символы, CLI, контракты, миграции, рабочий скилл, Dockerfile сервера и веб-клиента, локальный профиль проверочной БД и канонические материалы проекта. Точный список путей хранится в [files.txt](../tools/r5-source/files.txt). Проверка сверяет дерево HEAD со списком, обходит всю локальную историю, проверяет типы и размеры записей, запрещённые пути и признаки учётных данных. При изменении состава список обновляется после ревью добавленных и удалённых путей.

Сценарии R0 загружают синтетические Markdown-заметки. Локальный переход к Kotlin строится по сгенерированному Git-объекту. Worker проверяет Kotlin и TypeScript на временных синтетических Git-репозиториях, включая переходы между двумя SHA и повторное чтение прежней версии.

BookReader2 предоставляется заданию анализа из отдельного приватного репозитория Gitea с собственными привязкой, полномочиями и SHA. Рабочие настройки, исходные локальные отчёты, vault, модель и снимки проверяемого проекта поступают через отдельное хранилище среды.

## Установка и проверка

Запускайте команды в чистом checkout проверяемого SHA. Нужны Git, Node.js 24, npm 11 и OpenSSL в `PATH` для локального TLS. В PowerShell используйте `npm.cmd`, если политика исполнения блокирует `npm.ps1`. При подготовленном npm-кэше к командам установки можно добавить `--offline`.

```sh
git status --porcelain
git fsck --full --strict
node tools/r5-source/check.mjs
npm ci --no-audit --no-fund
npm ci --prefix tools/r0-identity --no-audit --no-fund
npm ci --prefix apps/server --no-audit --no-fund
npm ci --prefix apps/web --no-audit --no-fund
npm ci --prefix apps/worker --no-audit --no-fund
npm run typecheck
npm --prefix tools/r0-identity run typecheck
npm --prefix apps/server run typecheck
npm --prefix apps/worker run typecheck
npm --prefix apps/web run typecheck
npm run test:memory
npm run r0:check
npm run r0:permalink
npm --prefix apps/worker test
npm --prefix apps/web run build
```

Для серверных и браузерных интеграций создайте отдельный экземпляр PostgreSQL 19 с Unicode-классификацией и вторую БД с локалью `C`. [Профиль PostgreSQL](../deploy/r5-source/postgres.compose.yaml)

Для параллельного запуска задайте отдельное имя Compose-проекта и свободную подсеть в `R5_SOURCE_DB_SUBNET`. Порт PostgreSQL назначается автоматически на loopback.

```sh
# Установите R5_SOURCE_DB_PASSWORD в окружении через защищённый ввод.
docker compose -p obsidian-r5-source -f deploy/r5-source/postgres.compose.yaml up -d --wait
docker compose -p obsidian-r5-source -f deploy/r5-source/postgres.compose.yaml port postgres 5432
docker compose -p obsidian-r5-source -f deploy/r5-source/postgres.compose.yaml exec -T postgres \
  psql -U r5_source -d r5_source -c "CREATE DATABASE r5_plain TEMPLATE template0 LOCALE_PROVIDER libc LOCALE 'C';"
```

Из корня выполните миграции отдельной базы через `npm --prefix apps/server run migrate`. Передайте её URL в `DATABASE_URL`. Первый запуск должен применить 001–017, повтор должен сообщить, что схема актуальна. Для тестов задайте те же параметры подключения в перечисленных ниже переменных. Для `R2_PLAIN_C_TEST_DATABASE_URL` укажите базу `r5_plain`.

```text
R1_IDENTITY_TEST_DATABASE_URL
R1_PROJECTS_TEST_DATABASE_URL
R2_DOCUMENTS_TEST_DATABASE_URL
R2_PLAIN_C_TEST_DATABASE_URL
R23_COMMENTS_TEST_DATABASE_URL
R24_SECTIONS_TEST_DATABASE_URL
R25_PROMPTS_TEST_DATABASE_URL
R26_GENERATION_TEST_DATABASE_URL
R31_ARCHITECTURE_TEST_DATABASE_URL
R32_CODE_LINKS_TEST_DATABASE_URL
R41_ACCESS_TEST_DATABASE_URL
R41_MCP_TEST_DATABASE_URL
R41_WRITE_DOMAIN_TEST_DATABASE_URL
```

```sh
(cd apps/server && node --import tsx --test test/*.test.ts)
(cd apps/web && node --import ../server/node_modules/tsx/dist/loader.mjs --test test/*.test.ts)
```

Для браузерных сценариев используйте Edge и отдельную установку `playwright-core`. Укажите абсолютный путь к её `index.mjs` в `R24_SECTIONS_TEST_PLAYWRIGHT`, `R25_PROMPTS_TEST_PLAYWRIGHT`, `R26_GENERATION_TEST_PLAYWRIGHT` и `R42_MCP_TEST_PLAYWRIGHT`. Перед запуском соберите `apps/web`. Для подробностей об интерактивных проверках см. [разделы](R2-SECTIONS.md), [промпты](R2-PROMPTS.md), [генерацию](R2-GENERATION.md) и [интеграцию MCP](R4-LOCAL-MEMORY.md).

После прогона остановите временный экземпляр командой `docker compose -p obsidian-r5-source -f deploy/r5-source/postgres.compose.yaml down`. Для релизных Dockerfile используются отдельные контексты кэшей npm.

```sh
docker buildx build --network=none --pull=false --load \
  --build-context npm-cache=/path/to/server-npm-cache \
  -f tools/r1-docker/Server.Dockerfile -t obsidian-server:r5-source .
docker buildx build --network=none --pull=false --load \
  --build-context gateway-source=tools/r1-docker \
  --build-context web-npm-cache=/path/to/web-npm-cache \
  -f tools/r1-docker/Web.Dockerfile -t obsidian-web:r5-source apps/web
```

## Файловое зеркало

Начальный снимок оформляется в отдельном локальном репозитории. Для первого зеркалирования используйте локальный абсолютный путь кандидата и `git clone --mirror --no-local <путь-к-кандидату> <путь-к-зеркалу.git>`. Сравните полные SHA через `git -C <путь-к-кандидату> rev-parse HEAD` и `git --git-dir=<путь-к-зеркалу.git> rev-parse refs/heads/r5-source`. Сборку можно повторить через локальный clone зеркала с `--no-local` и checkout по полному SHA.

Для обновления файлового зеркала сначала проверьте состав и сборку нового SHA. Обновляйте согласованную ветку из локального кандидата только fast-forward по локальному пути и заново сверяйте SHA. Публикация в GitHub и запись во внутреннее сетевое зеркало требуют отдельного согласования полного SHA, репозитория и ветки либо тега. После разрешённой записи прочитайте полный SHA удалённой ссылки и сопоставьте его с согласованным кандидатом.
