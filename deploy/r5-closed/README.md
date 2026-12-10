# Закрытый контур R5.4–R5.5

Профиль рассчитан на Linux amd64 и отдельный проект rootless Docker Compose. Проверенные версии стенда и платформы записываются вместе с доказательствами. Используются PostgreSQL 19.0, Jenkins 2.580.3 с JDK 21, Gitea 1.26.3, Node 24.18.0, Hermes Agent v1.0.0 (Docker, upstream `2e0157dd`) и отдельно обслуживаемый Qwen. Digest базовых образов указываются в [Compose](compose.yaml) и [сценарии сборки](r5). Профиль проверен на Docker 29.9.3 и Compose 2.40.3.

## Подготовка

Нужны Bash, Python 3, Git, OpenSSL, Docker BuildKit, rootless Compose, свободное место под несколько гигабайт образов и локальные копии зависимостей из lock-файлов для Linux amd64 с glibc. Помимо обычных npm-пакетов кэш должен содержать нативные tarball Rollup 4.70.1 и esbuild 0.28.2 для Linux x64. Формируйте кэш на подготовительной машине с теми же lock-файлами. Образы загружаются заранее. Сборка использует `--network=none --pull=false`, команды Compose используют `--pull never --no-build`.

Клонируйте исходники в закрытый каталог оператора с `umask 022` для самой команды `git clone`. PostgreSQL, Gitea и Node читают смонтированные сценарии из checkout под собственными UID. Например, у `deploy/r5-closed/database.sh` должен быть режим `0644`. Каталог состояния, ключи и резервные копии создавайте с `umask 077`. Если первоначальная инициализация PostgreSQL остановилась с `Permission denied`, исправьте режимы checkout и повторите запуск с новым именем проекта Compose и новым каталогом состояния. Новый том нужен для штатного повторного запуска сценария инициализации PostgreSQL.

Копия BookReader2 для приёмки имеет SHA `280c19156d61cbf05eb63d806710af953c8b2491` на `main`. Подготовьте её из разрешённой копии по процедуре диагностики BookReader2. Профиль передаёт модели ограниченные фрагменты четырёх разрешённых исходных файлов. Git-данные двух репозиториев и учётные данные различаются. Файловое зеркало продукта доступно Jenkins только для чтения. Фикстура создаёт приватные репозитории в своём Gitea и сверяет оба SHA. [Процедура подготовки снимка](../../docs/BOOKREADER2-CI-PROBE.md)

```bash
export R5_CLOSED_PROJECT=obsidian-r55
export R5_CLOSED_STATE="$HOME/.local/state/obsidian-r55"
r5=(bash deploy/r5-closed/r5)
"${r5[@]}" prepare /path/to/approved-product-checkout "$PRODUCT_SHA" /path/to/bookreader-checkout /path/to/npm/_cacache
"${r5[@]}" build
"${r5[@]}" up -d --wait --no-build --pull never gitea jenkins gateway worker-api
"${r5[@]}" seed-gitea
```

Для нового проекта рабочий каталог состояния должен отсутствовать. При параллельном запуске выберите своё имя, каталог, свободный префикс `R5_CLOSED_SUBNET_PREFIX` из трёх октетов, `R5_CLOSED_WEB_SUBNET` и `R5_CLOSED_GATEWAY_IP`. Профиль использует отдельные базы и роли для платформы, сборки и Gitea. Jenkins выполняет две Freestyle-задачи на одном исполнителе одноразового контроллера. Платформа проверяет отдельные ограниченные гранты на регистрацию и обработку. Продуктовая сборка и доступ к модели работают в разных сетях. [Задания Jenkins и области грантов](../../docs/R5-CI.md)

Профиль `pr-review` добавляет worker для отдельного задания `obsidian-pr-review`. Ему требуются свои гранты и зеркало с PR refs. [Настройка R6](../../docs/R6-PR-REVIEW.md)

## Модель, TLS и контракт

Сервисы подключены только к внутренним сетям. В общей выделенной сети Qwen из этого проекта находится только Hermes. Qwen на Windows слушает loopback и доступен через выделенный внутренний мост. Параметры проверенного процесса приведены в инструкции Qwen. Для текущей площадки ориентиры составляют `llama.cpp 10066 (86a9c79f8)`, файл `Qwen3.6-35B-A3B-Q4_K_M.gguf`, модель `qwen3.6-35b-a3b`, контекст 65 536. Путь к Qwen bearer-файлу указывает оператор. Для endpoint без авторизации передайте `/dev/null`. [Версии, SHA-256 и мост Qwen](../r5-qwen/README.md)

```bash
export R5_QWEN_URL=http://qwen-relay:18086/v1
export R5_QWEN_MODEL=qwen3.6-35b-a3b R5_QWEN_CONTEXT=65536
export R5_QWEN_KEY_FILE=/private/operator/qwen-key
"${r5[@]}" hermes-config "$R5_QWEN_URL" "$R5_QWEN_KEY_FILE"
"${r5[@]}" exec -T --user hermes hermes /opt/hermes/.venv/bin/python - --model \
  < deploy/r5-environment/smoke-hermes.py
```

Платформа и worker вызывают закрытый HTTPS relay `https://hermes:8643/v1/chat/completions`, который передаёт запрос в loopback API Hermes на 8642. Настройки `R5_HERMES_URL`, `R5_HERMES_TOKEN_FILE` и `R5_HERMES_MODEL` задаются вместе. Проверяются CA и имя сервера. Используются bearer, виртуальная модель `hermes-agent`, отдельно заданная фактическая модель Qwen, непотоковый ответ и новый UUID сессии на вызов. UUID одновременно служит `Idempotency-Key`. Клиент выполняет один прямой HTTPS-запрос на попытку и применяет общий предел 480 секунд на соединение, получение заголовков и чтение всего ответа. Превышение предела даёт `analysis_timeout`. CI даёт вызову десятиминутную аренду. Предпросмотр раздела возвращает HTTP 202 и позволяет читать результат по идентификатору запуска до истечения 510 секунд. Проверяются полнота ответа, схема и идентификатор завершения Hermes. Инструменты API и агентская память отключены. Предпросмотр использует точные версии связанных промптов и текущую базовую редакцию.

CA генерируется для данного экземпляра. Подключение Jenkins к шлюзу платформы и worker к маршруту выполнения защищено TLS. В одноразовой сети Git и локальный upstream Qwen используют внутренний HTTP. Входящие порты не публикуются. Для оператора доступны команды `exec` в профиле. Убедитесь, что согласованный OIDC доступен внутри закрытой сети, если нужен интерактивный вход. Приёмка использует выделенную синтетическую сессию. Проверьте согласованные origin и TLS-имя для браузера. Пароли, ключи TLS, bearer-файлы и временная сессия находятся в каталоге оператора с правами `0700` и монтируются только в необходимые сервисы.

## Приёмка

Проверьте, что `BASELINE_PRODUCT_SHA` доступен в локальном зеркале и отличается от выпускаемого SHA. Для архивного выпуска R5.5 проверены кандидат `3bd14f4a386fdc07a982a0455d979ad19382d78e` и база возврата `f8255a850c6b4555f577644812033da65609868e`. Параметры базового SHA из другой поставки сверяйте по её квитанции выпуска.

```bash
bash deploy/r5-closed/run-acceptance.sh /path/to/private/evidence "$BASELINE_PRODUCT_SHA"
```

Проверка собирает базовый и текущий SHA в Jenkins, сверяет артефакт, готовность и возврат. Отдельная задача проверяет checkout BookReader2 и регистрирует запуск. Сценарий ждёт предложения с проверяемыми ссылками, сверяет точный повтор и повторяет анализ после добавления синтетического факта в копию репозитория. Предпросмотр сверяет происхождение и неизменность текущей редакции. Для отдельной проверки модели применяется локальный тестовый endpoint, который отклоняет генерацию. Второй сценарий использует недоступный адрес в изолированном контуре и не меняет общие настройки Qwen. Оба отказа сохраняют текущую редакцию. Завершает тест явная публикация успешного раздела сопровождающим и чтение по исходному `ProjectId` через MCP.

Проверка недоступного маршрута ждёт штатные повторы Hermes. Признаки завершившегося отказа — `failed`, код `analysis_failed`, пустые `proposalRevisionId` и `proposalHref` и совпадение текущей редакции с исходной. Если Hermes передал ID ошибочного ответа, он сохраняется для диагностики.

## Перенос, диагностика и остановка

```bash
bash deploy/r5-closed/offline-package.sh export /path/to/new/private/offline-package
# На принимающей машине сначала сверьте контрольные суммы с доверенной копией.
(cd /path/to/private/offline-package && sha256sum -c SHA256SUMS)
(umask 022; git clone --branch r5-source /path/to/private/offline-package/product.bundle /path/to/operator/checkout)
cd /path/to/operator/checkout
bash deploy/r5-closed/offline-package.sh import /path/to/private/offline-package
```

Пакет хранит Git bundle обоих репозиториев, кэш npm, контейнерные образы и проверяемые контрольные суммы. Сравните `SHA256SUMS` с доверенной копией перед импортом. Для выпуска Jenkins хранит отдельный артефакт и SHA-256. Веса Qwen остаются на сервере модели и обслуживаются по его инструкции. Импорт сверяет контрольные суммы и ID образов и создаёт новые локальные секреты. Приёмка R8.3 предусматривает независимый повтор в чистой среде.

Используйте `r5 ps`, `r5 logs server worker hermes`, журналы Jenkins и квитанции запуска. Не включайте HTTP-трассировку с заголовками. Для согласованного снимка состояния с работающей PostgreSQL выполните следующее из доверенного операторского сеанса.

```bash
umask 077
backup=/path/to/private/backup
mkdir "$backup"
"${r5[@]}" stop worker jenkins gateway server gitea hermes-tls hermes
for db in platform product gitea; do
  "${r5[@]}" exec -T postgres pg_dump -U postgres --format=custom "$db" > "$backup/$db.pg"
done
tar -cpf "$backup/operator-state.tar" -C "$R5_CLOSED_STATE" .
for volume in gitea-data gitea-config jenkins hermes; do
  docker run --rm --pull never --network none --entrypoint tar \
    -v "${R5_CLOSED_PROJECT}_$volume:/volume:ro" node:24.18.0-bookworm-slim \
    -C /volume -cpf - . > "$backup/$volume.tar"
done
(cd "$backup" && sha256sum ./*.tar ./*.pg > SHA256SUMS)
```

Для восстановления используйте новый каталог состояния и отдельный проект Compose. Сверьте контрольные суммы, распакуйте `operator-state.tar` в пустой каталог с правами `0700` и проверьте наличие тех же ID образов. Задайте новые `R5_CLOSED_PROJECT`, `R5_CLOSED_STATE`, `R5_CLOSED_SUBNET_PREFIX`, `R5_CLOSED_WEB_SUBNET` и `R5_CLOSED_GATEWAY_IP`. Остановите исходный PostgreSQL после создания копии, если проверяете восстановление при недоступном источнике. Для томов используйте создание контейнеров через Compose, чтобы тома получили нужные метки.

```bash
"${r5[@]}" create --no-build --pull never gitea jenkins hermes
for volume in gitea-data gitea-config jenkins hermes; do
  docker run --rm -i --pull never --network none --entrypoint tar \
    -v "${R5_CLOSED_PROJECT}_$volume:/volume" node:24.18.0-bookworm-slim \
    -C /volume -xpf - < "$backup/$volume.tar"
done
"${r5[@]}" up -d --wait --no-build --pull never postgres
for db in platform product gitea; do
  "${r5[@]}" exec -T postgres pg_restore -U postgres --exit-on-error -d "$db" < "$backup/$db.pg"
done
"${r5[@]}" up -d --wait --no-build --pull never gitea jenkins gateway worker-api hermes-tls worker
```

До запуска прикладных сервисов сверьте строки и контрольные суммы таблиц всех пользовательских схем, включая схемы выпусков в базе `product`. После запуска повторите проверку HTTPS-готовности из Jenkins с локальным CA, сверку Git refs, проверку истории Jenkins и вызов модели из среды Hermes. Для чтения проверенного зеркала из Jenkins примените `git -c safe.directory=/r5/product.git -C /r5/product.git rev-parse refs/heads/r5-source`. Настройка действует только для этой команды. Снимки содержат секреты и закрытые результаты. Остановите проект командой `r5 --profile acceptance down`, которая сохраняет тома.
