# R0.2. Локальная техническая проверка

Эта сводка связывает воспроизводимые прогоны R0.2 с оставшимися условиями R0. В R0.1 владелец согласовал роли R1.1, однократное начальное назначение первого администратора оператором среды и сопровождающего как базового утверждающего документы. R1.1 начинается после полной приёмки R0. [Матрица ролей](PRODUCT.md#люди-и-доступ) · [ADR 0003](Decisions/0003-access.md) · [Условия R0 и порядок этапов](ROADMAP.md#r0)

## Сводка прогонов

| Сценарий | Результат | Как повторить |
|---|---|---|
| Базовый стенд и браузер Orca | На демонстрационных данных проверены импорт Markdown, Mermaid-карта, текущая и прежняя редакции по HTTP и MCP, якорь замечания, отказ для скрытого проекта и переход на синтетическое Kotlin-объявление. Объявление BookReader сверено по локальному Git. Внешний переход BookReader остаётся открытым. | [Стенд](#повтор-проверки) · [Браузер Orca](#браузер-orca) |
| OIDC, роли и привязка | Независимо подтверждены вход по HTTP и HTTPS через два локальных OIDC-провайдера, начальное назначение, выдача и отзыв членства и общий `404`. При реальном переименовании закрытого синтетического репозитория в локальной Gitea 1.26.3 сохранились ID репозитория, SHA ветки, `ProjectId` и все три роли в открытых сессиях. Проверки с целевым IdP и GitHub App остаются открытыми. | [Повтор проверки OIDC](R0-IDENTITY.md#повтор-проверки) · [Переименование в Gitea](R0-IDENTITY.md#переименование-в-локальном-gitea) |
| PostgreSQL по TCP | Независимо подтверждены `R0_POSTGRES_OK` на Ubuntu под WSL2 с TLS 1.3 и на Windows без TLS, перезапуск, дамп и восстановление в отдельную БД того же кластера. Оба прогона проверили полный якорь замечания и отсутствие заголовка сессии в MCP. Отдельные прогоны под Ubuntu выявили обе внесённые регрессии, связанные с полнотой якоря и появлением заголовка сессии. Целевой деплой остаётся открытым. | [Повтор прогонов и регрессий](R0-LINUX.md#повтор-после-правок-по-независимой-проверке) · [Подготовка Windows](#сетевой-postgresql-на-loopback) |
| Восстановление PostgreSQL на отдельном кластере | Независимо повторено на Ubuntu под WSL2. Источник остановили до загрузки архива из отдельного каталога на том же хосте. На приёмнике создали роли миграции и приложения, назначили и проверили права. Хеши шести таблиц совпали, восстановленные редакции открылись по HTTP и MCP. Редакция, созданная после снимка, на приёмнике отсутствовала. | [Прогон восстановления](R0-LINUX.md#восстановление-на-отдельном-экземпляре) |
| Модельный ход Codex App Server | Независимый повтор в чистой копии на Codex App Server 0.174.0 дал `R0_MODEL_MCP_OK` и два вызова MCP `2025-06-18` без сессии. Чтение BookReader получило `completed`, запрос к скрытому проекту — `failed` с `Not found`. Контроль без MCP не добавил запросов к стенду. Строгая проверка типов двух файлов прошла. | [Модельный ход](R0-CLIENTS.md#локальный-прогон-модели-и-mcp) |
| Управляемый Orca Desktop на Linux | Исполнитель провёл демонстрационный прогон Orca Desktop 1.4.291 в чистом WSL2. Оба чата получили `structured`. В назначенной папке редакция BookReader совпала с HTTP, скрытый проект вернул `Not found`. Журнал показал два вызова MCP `2025-06-18` без сессии. Контрольная папка не получила инструмент и не добавила вызовов MCP. Независимая проверка сверила журнал и повторила отдельный App Server. Полную Desktop-сессию независимо не повторяли. | [Прогон Orca Desktop](R0-CLIENTS.md#полный-прогон-в-orca-desktop-на-linux) · [Журнал Desktop](../tools/r0-clients/orca-linux-2026-12-07.txt) |
| CI-скрипт и шаблон | Независимо подтверждены `R0_RUNNER_CHECK_OK` в локальной копии, статическая проверка workflow и разбор PowerShell. Локальный прогон проверил MCP `2026-07-28` и `2025-11-25`. Задание на настоящем runner остаётся открытым. | [Локальный прогон и сценарий для runner](R0-CLIENTS.md#приёмка-на-настоящем-github-actions-runner) |

## Базовый стенд

Проверено 7 декабря 2026 года на Windows x64, Node.js 24.18.0, npm 11.16.0, Orca 1.4.291 и Codex CLI 0.174.0. Сценарий работает с демонстрационными данными и слушает только `127.0.0.1`. Учётные записи и Bearer в стенде синтетические. `r0:serve` и обычный `r0:check` используют PGlite в памяти. `r0:postgres` запускает те же HTTP- и MCP-маршруты Fastify с временным кластером PostgreSQL по TCP. [Контракты](../packages/contracts/src/) · [Стенд](../tools/r0/)

## Повтор проверки

Из корня проекта в PowerShell.

```powershell
node --version
npm --version
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
npm run r0:check
npm run r0:permalink
codex --version
npm run r0:codex
```

`r0:check` поднимает Fastify и PGlite на свободном порту, выполняет проверки по HTTP и MCP и завершает сервер. Для локальной ссылки нужна команда `git` в PATH. Сервер создаёт временный Git-репозиторий с синтетическим Kotlin и формирует страницу исходника из `git show SHA:ReaderActivity.kt`. При штатной остановке временный репозиторий удаляется. `r0:permalink` по умолчанию читает реальный `E:/Project/BookReader/BookReader`. Другой путь передаётся через `npm run r0:permalink -- <путь>`. Исключение Git safe.directory действует на отдельные команды чтения. `r0:codex` запускает отдельный Codex App Server и демосервер. Для другой установки можно передать абсолютный путь к `codex.exe` через `npm run r0:codex -- <путь>`.

| Проверка | Наблюдение |
|---|---|
| Установка и типы | npm установил зависимости из lock-файла. `tsc --noEmit` завершился с кодом 0. TypeScript проверяет собственные исходники, `skipLibCheck` пропускает внешние декларации, включая ссылки PGlite на типы Emscripten. |
| Импорт | HTTP вернул `index` и `overview` с Markdown, полностью совпавшим с текстом UTF-8 из `vault/00-Start.md` и `vault/Projects/BookReader.md`. У каждой заметки сохранился путь исходника. Документ `architecture` содержит Mermaid по пяти компонентам и четырём связям из `mockups/data.js`. Идентификатор репозитория `demo-bookreader` синтетический. |
| Редакции и замечание | Обновление дало `201 accepted`, точный повтор `200 unchanged` с тем же ID, другой текст со старой ожидаемой редакцией `409 conflict`. После обновления POST замечания к прежней редакции вернул `201` и сохранил раздел `flow` и цитату. Для той же цитаты на новой редакции получен `422`. GET возвращает обе редакции при выборе соответствующего ID. |
| Права | Каталог вернул только BookReader. HTTP-чтение, список замечаний, попытка комментирования скрытого проекта и MCP-чтение скрытого проекта отклонены. Для записи сервисом проверены отказы при подмене проекта, ключа, типа документа или происхождения. Запрос MCP без Bearer получил `401`, запрос с чужим Origin — `403`. |
| SQL | `r0:check` прошёл на PGlite 0.6.1 (PostgreSQL 19.0, WASM). Сетевые прогоны с отдельными соединениями и восстановлением описаны отдельно. [Результаты PostgreSQL](R0-LINUX.md#результат) |
| `RunKey` | Повтор разбора тех же данных дал тот же ключ. Замена base SHA у того же PR дала другой ключ. Снимок PR без base SHA отвергнут. Этот тест проверяет форму и идентичность ключа. |
| MCP SDK 2.4.0 | Через реальный Streamable HTTP SDK-клиент выполнил `server/discover` с `2026-07-28` и отдельный `initialize` с `2025-11-25`. В каждом режиме `tools/list` и `tools/call` дали список проектов и обе редакции, совпавшие целиком с HTTP JSON. Ни один ответ не выдал `Mcp-Session-Id`. При старом режиме `notifications/initialized` получил `202`, GET получил `405`, вызовы инструментов завершились с HTTP `200`. |
| Codex CLI 0.174.0 | Нативный бинарник через App Server получил инструменты в `mcpServerStatus/list` и вызвал `document_read` через `mcpServer/tool/call`. BookReader совпал с HTTP-ответом, скрытый проект вернул `Not found`. На стороне сервера наблюдались `initialize` и `tools/call` с `2025-06-18`, без `Mcp-Session-Id`. Тест выполняет вызов инструмента без модельного хода. |
| Постоянная ссылка | Клик в Orca открыл синтетическую фикстуру `ReaderActivity.kt#L4` на коммите `b06c315513c582f6296dc6d3213831b271aa9439`. Локальный `git show` реального BookReader по `122a6e79f948c9ec9ea3632d96c5446bf73b6221` подтвердил `class ReaderActivity : ComponentActivity() {` на строке 34 и пакет `dev.bookreader.reader`. Анонимный запрос постоянной ссылки BookReader на GitHub получил `404`. |

## Браузер Orca

Поднимите свежий стенд в отдельном терминале и оставьте его запущенным до конца браузерной проверки. Завершите стенд сочетанием Ctrl+C.

```powershell
npm run r0:serve
```

В другом терминале Orca из того же каталога выполните команды. Подставьте `browserPageId` из ответа `tab create`. Проверку с адресом запускайте один раз на свежем стенде, поскольку она изменяет данные в памяти.

```powershell
$page = (orca tab create --worktree 'path:E:/Project/Obsidian' --url http://127.0.0.1:38742/ --json | ConvertFrom-Json).result.browserPageId
orca wait --page $page --selector '#diagram svg' --timeout 10000 --json
orca eval --page $page --expression "({nodes:document.querySelectorAll('#diagram svg .node').length,edges:document.querySelectorAll('#diagram svg .flowchart-link').length,fixture:document.querySelector('#kotlin').href,bookreader:document.querySelector('#bookreader-kotlin').href})" --json
orca click --page $page --selector '#kotlin' --json
orca eval --page $page --expression "({url:location.href,commit:document.querySelector('#commit').textContent,target:document.querySelector(':target').id,declaration:document.querySelector(':target code').textContent})" --json
orca back --page $page --json
orca wait --page $page --selector '#diagram svg' --timeout 10000 --json
npm run r0:check -- http://127.0.0.1:38742/
orca reload --page $page --json
orca wait --page $page --selector '#comments a' --timeout 10000 --json
orca snapshot --page $page --selector main --depth 4 --urls
orca click --page $page --selector '#comments a' --json
orca goto --page $page --url 'http://127.0.0.1:38742/?projectId=00000000-0000-4000-8000-000000000002' --json
orca wait --page $page --text 'Карта недоступна (HTTP 404)' --timeout 10000 --json
orca tab close --page $page --json
```

Orca отрисовала SVG с 5 узлами и 4 рёбрами и показала только BookReader в каталоге. Щелчок по локальной ссылке открыл `/demo/kotlin/b06c315513c582f6296dc6d3213831b271aa9439/ReaderActivity.kt#L4`. Проверка DOM увидела `L4` в `:target` и `class ReaderActivity {` в коде этой строки. Стенд отвечает за один разрешённый SHA и один синтетический файл. `r0:check` также получил `404` при подмене SHA.

В повторном прогоне текущей редакцией после обновления стала `5ce4129b-e529-43ed-a050-67a6be9db21f`. Щелчок по ссылке замечания `8c9108f5-1cb8-4926-8741-3240e44a393a` открыл прежнюю редакцию `cc92e657-9cf2-48a9-b451-c9f3649a7fb6`. Прямой URL скрытой карты показал `Карта недоступна (HTTP 404)`. Проверка по HTTP и MCP подтвердила полное совпадение обеих редакций. Идентификаторы редакций и замечаний меняются при повторе.

Для внешнего перехода BookReader нужен URL того же объекта Git с доступом для тестовой роли. Проверенный анонимный запрос вернул `404`. [Постоянная ссылка BookReader](https://github.com/fangarh/BookReader/blob/122a6e79f948c9ec9ea3632d96c5446bf73b6221/app/src/main/java/dev/bookreader/reader/ReaderActivity.kt#L34)

## Сетевой PostgreSQL на loopback

Штатные `initdb` и `pg_ctl` из переносимого ZIP EDB запускают отдельный кластер PostgreSQL 19.0 без установки программы или службы. `pg` 8.23.1 открывает соединения TCP. Скрипт выбирает свободный порт, привязывает сервер к `127.0.0.1`, создаёт случайный пароль для синтетической роли с SCRAM и удаляет временный кластер после остановки. SHA-256 проверенного архива `BC397F1E58F018E364262074C2E9D960F6169E7436892DBE6E73313D1BB201FF`. [Бинарный архив PostgreSQL для Windows](https://www.enterprisedb.com/download-postgresql-binaries) · [pg_ctl](https://www.postgresql.org/docs/19/app-pg-ctl.html)

```powershell
$bundle = Join-Path ([System.IO.Path]::GetTempPath()) ('obsidian-r0-pg-binaries-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $bundle | Out-Null
$zip = Join-Path $bundle 'postgresql-19.0-1-windows-x64-binaries.zip'
$url = 'https://get.enterprisedb.com/postgresql/postgresql-19.0-1-windows-x64-binaries.zip'
$checksumLine = curl.exe --fail --silent --show-error --location "$url.sha256"
if ($LASTEXITCODE -ne 0 -or $checksumLine -notmatch '^([a-fA-F0-9]{64})\s') { throw 'EDB checksum unavailable' }
$expected = $Matches[1]
curl.exe --fail --silent --show-error --location --output $zip $url
if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $expected) { throw 'EDB ZIP verification failed' }
Expand-Archive -LiteralPath $zip -DestinationPath $bundle
npm run r0:postgres -- (Join-Path $bundle 'pgsql/bin')
```

На Windows x64 приложение подключилось к PostgreSQL 19.0 по loopback TCP без TLS. Два запуска Fastify на пустой БД оставили одну запись версии схемы и четыре исходные редакции. `pg_blocking_pids` подтвердил ожидание блокировки у двух HTTP-запросов на разных соединениях. Для одинаковых записей приложение вернуло `201` и `200` с одной редакцией, для разных текстов с одним ожидаемым ID — `201` и `409`. Схема вернула `23503` для межпроектного якоря и `23505` для повторяющегося отпечатка исходной редакции.

Текущая и исходная редакции совпали в HTTP и MCP, HTTP вернул замечание с полным якорем к исходной редакции. В ответах MCP проверено отсутствие `Mcp-Session-Id`. Ответы повторно сверены после `pg_ctl restart -m fast` и после восстановления дампа в отдельную БД `r0_restored` того же кластера. Совпал SHA-256 содержимого шести таблиц. Последующий независимый прогон в WSL2 подтвердил восстановление на отдельном локальном кластере. На целевой площадке остаётся повторить его с копией из внешнего хранилища. [Журнал Windows](../tools/r0/evidence/postgres-windows-2026-12-07.log) · [Восстановление на отдельном экземпляре](R0-LINUX.md#восстановление-на-отдельном-экземпляре)

Локальный прогон с TLS выполнен на Ubuntu в WSL2. Целевая Linux VM требует отдельной проверки с выбранными параметрами TLS и сетевого подключения, согласованным корпусом, нагрузкой, замерами ресурсов, резервированием и бюджетом. [Прогон Ubuntu](R0-LINUX.md) · [ADR о среде](Decisions/0004-first-environment.md)

## Отдельный Codex App Server в терминале Orca

Воспроизведено в новом терминале Orca с нативным Codex App Server 0.174.0. Probe создаёт временный каталог конфигурации, запускает Codex с синтетическим Bearer и loopback-провайдером и вызывает инструменты без модельного хода. Терминал вывел `R0_CODEX_MCP_OK`, та же редакция вернулась через HTTP и вызов Codex, скрытый проект получил отказ. Трасса сервера показала `2025-06-18` и отсутствие MCP-сессии.

```powershell
$session = (orca terminal create --worktree 'path:E:/Project/Obsidian' --title 'R0 Codex MCP local' --shell cmd.exe --command 'npm.cmd run r0:codex && echo R0_CODEX_MCP_OK' --json | ConvertFrom-Json).result.terminal.handle
(orca terminal read --terminal $session --limit 40 --json | ConvertFrom-Json).result.terminal.tail
orca terminal close --terminal $session --json
```

Для повтора модельного хода отдельного App Server включите в копию R0 каталог `tools/r0-clients/` со скриптом и модельной фикстурой. Для управляемой сессии есть демонстрационный прогон Orca Desktop в WSL2. На Windows подтверждено назначение MCP одной папке. Изоляция и вызов из управляемого чата на Windows остаются открытыми при выборе Windows для целевой конфигурации. [Модельный ход App Server](R0-CLIENTS.md#локальный-прогон-модели-и-mcp) · [Демонстрационный прогон Linux](R0-CLIENTS.md#полный-прогон-в-orca-desktop-на-linux) · [Проверка Windows](R0-CLIENTS.md#изоляция-orca-и-предел-cli)

## Проверка имеющейся инфраструктуры и оставшиеся условия R0

Для оставшихся проверок R0 в целевой конфигурации нужны перечисленные ниже внешние данные и доступы. [Условия R0](ROADMAP.md#r0)

| Что требуется | Какие данные или доступ нужны |
|---|---|
| Целевые IdP и GitHub App | Тестовый HTTPS IdP с зарегистрированным OIDC-клиентом, согласованным redirect URI и тестовыми учётными записями, включая подтверждённую пару `(issuer, subject)` для первого администратора. Тестовая установка GitHub App с согласованным доступом к метаданным выделенного репозитория, который можно переименовать. [Условия целевой проверки](R0-IDENTITY.md#условия-приёмки-в-целевой-конфигурации) |
| Целевая площадка и замеры | Доступ к Linux VM-кандидату, приватному сетевому PostgreSQL с TLS и постоянным томом. Согласованные профиль нагрузки, корпус и пороги RPO/RTO. Внешнее хранилище копий и отдельный экземпляр PostgreSQL для проверки восстановления, ролей и прав, точки восстановления и времени до готовности приложения. [Данные для замеров](R0-LINUX.md#данные-для-выбора-выделенного-хоста) · [ADR о среде](Decisions/0004-first-environment.md) |
| Развёрнутая авторизация MCP | Адрес тестового MCP, согласованный способ авторизации целевого клиента и подтверждённая привязка тестового репозитория. [ADR о доступе](Decisions/0003-access.md) |
| Настоящий runner | Доступная CI-песочница, ветка с шаблоном и метка назначенного ей runner. Текущий шаблон рассчитан на Windows x64. [Приёмка runner](R0-CLIENTS.md#приёмка-на-настоящем-github-actions-runner) |
| Внешняя ссылка BookReader | URL, доступный тестовой роли и ведущий к объявлению в том же проверенном коммите BookReader. [Локальная и внешняя проверки объявления](#браузер-orca) |

[Хранилище и сравнение с Sync.CMD](Decisions/0001-storage.md) · [Режим MCP](Decisions/0002-mcp.md) · [Доступ](Decisions/0003-access.md) · [Среда](Decisions/0004-first-environment.md)
