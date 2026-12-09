# Локальный стенд Obsidian R5

Профиль `obsidian-r5-environment` работает в Ubuntu-24.04 WSL под `webpartner` с rootless Docker. Для платформы он использует действующий экземпляр R4.1.

| Сервис | Адрес |
| --- | --- |
| Gitea | `http://127.0.0.1:40504/` · для Jenkins `http://gitea:3000` |
| Jenkins | `http://127.0.0.1:40505/` |
| Obsidian R4.1 | `https://127.0.0.1:40416/` · в Jenkins TCP-маршрут `platform-route:40416` |
| Hermes v1.0.0 | `http://127.0.0.1:8642/v1` внутри контейнера Hermes |
| Qwen из Hermes | `http://qwen-relay:18086/v1` в отдельной внутренней сети `obsidian-r5-qwen` |

Gitea использует собственный PostgreSQL и по умолчанию создаёт приватные репозитории. Jenkins запускается как контроллер с нулём исполнителей и выключенным входящим портом агентов. Доступ к Docker socket и DinD отсутствует. Контейнеры подключены к внутренним сетям. Доступ из Windows к двум UI проходит через loopback WSL и локальные Unix-сокеты. Jenkins обращается к шлюзу платформы через отдельный Unix-сокет с сохранением TLS и исходного HTTPS-имени. У Hermes только внутренние сети, а API привязан к loopback самого контейнера.

## Подготовка и запуск

Команды выполняются из корня проекта в Ubuntu WSL. Профиль рассчитан на `linux/amd64`. Нужны запущенный rootless Docker Compose, пользовательский systemd и действующий шлюз R4.1 на порту 40416. R5 использует свой проект, тома и четыре подсети `10.251.240.0/28`, `10.251.240.16/28`, `10.251.240.32/28`, `10.251.240.48/28`. При конфликте адресов задайте соответственно `R5_CI_SUBNET`, `R5_DATABASE_SUBNET`, `R5_PLATFORM_SUBNET`, `R5_MODEL_SUBNET` до первого запуска.

```bash
r5=(bash deploy/r5-environment/r5)
"${r5[@]}" bootstrap
"${r5[@]}" config --quiet
"${r5[@]}" up -d --no-build --pull never --wait --wait-timeout 120
"${r5[@]}" gitea-admin
bash deploy/r5-environment/smoke-base.sh
```

`bootstrap` создаёт операторские секреты один раз в `~/.local/state/obsidian-r5-environment` с правами `0600`. Имя оператора в Gitea и Jenkins — `r5-admin`. Пароль Gitea записан в `gitea-admin.pass`, пароль Jenkins — в `jenkins.env`, ключ внутреннего API Hermes — в `hermes.env`. Доступ к PostgreSQL использует `database.env` и `gitea.env`. Файл `platform-ca.pem` содержит публичный CA существующего шлюза. Если имя контейнера шлюза отличается, задайте `R5_PLATFORM_GATEWAY` перед `bootstrap`. После смены CA выполните `bootstrap` и `"${r5[@]}" up -d --force-recreate --no-deps jenkins`.

Для запроса из Jenkins сохраняйте исходное имя TLS и используйте CA. Готовность платформы проверяет `smoke-base.sh`.

```bash
"${r5[@]}" exec -T jenkins curl --disable --noproxy '*' --fail \
  --cacert /r5/platform-ca.pem --connect-to 127.0.0.1:40416:platform-route:40416 \
  https://127.0.0.1:40416/health/ready
```

## Hermes и Qwen

Qwen работает в Windows отдельно. Его мост и процедура диагностики описаны в [инструкции Qwen](../r5-qwen/README.md). `hermes-up` проверяет, что выделенная сеть Qwen существует и имеет тип `internal bridge`. Для уже подготовленного маршрута используйте следующие команды. В другой среде подставьте согласованные URL, идентификатор модели, фактическое окно модели и путь к ключу. Последний аргумент можно опустить для endpoint без авторизации.

```bash
"${r5[@]}" hermes-up
"${r5[@]}" hermes-config http://qwen-relay:18086/v1 qwen3.6-35b-a3b 65536 \
  /mnt/c/Users/Admin/AppData/Local/Obsidian-R5-Qwen/api-key.txt
"${r5[@]}" --profile hermes exec -T --user hermes hermes /opt/hermes/.venv/bin/python - --model \
  < deploy/r5-environment/smoke-hermes.py
```

Параметр `R5_QWEN_NETWORK` задаёт имя подготовленной сети. Команда `hermes-config` сохраняет параметры модели в `/opt/data/config.yaml`, считывает ключ при необходимости в `/opt/data/.env` с правами `0600` и отключает инструменты на внутреннем API Hermes. У Hermes v1.0.0 минимальное окно составляет 64 000 токенов. Указывайте фактическое окно обслуживаемого процесса. Проверка без `--model` охватывает здоровье, bearer-аутентификацию и отсутствие исходящего публичного TCP. С `--model` она также проверяет список моделей по выделенному маршруту и синтетический ответ через API Hermes. [Минимальное окно Hermes](https://hermesagent.com/docs/getting-started/quickstart)

## Офлайн-образы и остановка

Точные Linux amd64 digest закреплены в [compose.yaml](compose.yaml). Локальный кэш уже содержал `gitea/gitea:1.26.3-rootless`, `postgres:19.0-bookworm` и `node:24.18.0-bookworm-slim`. Добавлены официальные `jenkins/jenkins:2.580.3-alpine-jdk21` и `nousresearch/hermes-agent:v1.0.0` без desktop-варианта. Стенд использует только локальные образы. [Образ Jenkins](https://hub.docker.com/r/jenkins/jenkins/tags?name=2.580.3-alpine-jdk21) · [Образ Hermes](https://hub.docker.com/r/nousresearch/hermes-agent/tags?name=v1.0.0)

| Новый образ | Сжатые слои и метаданные, MB | Размер после запуска по Docker, GB |
| --- | ---: | ---: |
| Jenkins | 159 | 0,38 |
| Hermes | 1 176 | 4,73 |

Три крупнейших сжатых слоя Hermes занимают около 542, 302 и 162 MB. Использованное место в файловой системе Ubuntu WSL за время развёртывания выросло с 90 304 544 768 до 95 594 389 504 байт, около 4,93 GiB. После удаления временных архивов в момент замера на C: было свободно 8,07 GiB, на E: — 57,47 GiB. Это замер всего окружения, включая параллельную работу на машине.

Для переноса на другую машину подготовьте архив всех пяти образов и отдельно рабочий экземпляр платформы с маршрутом Qwen. Сначала проверьте наличие закреплённых digest, затем экспортируйте образы по их тегам. Укажите доступный каталог с запасом места для архива.

```bash
bundle=/mnt/e/Project/obsidian-r5-offline
mkdir -p "$bundle"
mapfile -t refs < <("${r5[@]}" --profile hermes config --images | sort -u)
docker image inspect --format '{{.Id}}' "${refs[@]}"
docker save -o "$bundle/obsidian-r5-linux-amd64.tar" "${refs[@]%%@*}"
(cd "$bundle" && sha256sum obsidian-r5-linux-amd64.tar > SHA256SUMS)
```

На целевой машине выполните `sha256sum -c SHA256SUMS` в каталоге архива, затем `docker load -i obsidian-r5-linux-amd64.tar`. Повторите проверку digest перед запуском. Для первоначальной загрузки этой машины Jenkins и Hermes были перенесены из проверенных OCI-архивов, поскольку Docker Hub доступен с Windows, а сетевые обращения к реестру из WSL завершались по таймауту.

Для диагностики используйте `"${r5[@]}" --profile hermes ps` и журналы отдельных сервисов. Перед переносом данных сохраните операторский каталог как секретный, сделайте `pg_dump` базы `gitea` и снимки именованных томов Gitea, Jenkins и Hermes после остановки соответствующих сервисов. При восстановлении используйте те же digest и операторские секреты, затем повторите обе проверки.

```bash
"${r5[@]}" --profile hermes down
systemctl --user disable --now obsidian-r5-ui@{40504,40505}.socket obsidian-r5-route@platform.socket
```

Остановка сохраняет именованные тома и операторские секреты. Платформа R4.1 и инфраструктура Qwen управляются отдельно.

## Проверка 9 декабря 2026 года

- Из Windows Gitea и Jenkins ответили на loopback. Проверены вход обоих операторов, отказ анонимным запросам к API, состояние базы Gitea, доступ Jenkins к Gitea и готовность R4.1 по TLS с проверкой CA.
- Из контейнера Hermes проверены `/health`, отказ API без bearer-ключа, успешный запрос с действующим ключом, отсутствие публичного TCP и список моделей Qwen по выделенному маршруту. Синтетический запрос к `/v1/chat/completions` вернул `R5_OK`. Qwen обработал запрос примерно за 168 секунд. В профиле закреплено окно 65 536 токенов, подтверждённое на обслуживающем процессе.
- Первый вызов со штатным набором инструментов превысил 240 секунд. Проверенный профиль отключает инструменты на API. Smoke использует новую сессию для каждого запуска и ждёт ответ до 420 секунд.

Стенд даёт сервисы и проверяемые маршруты. Сквозная продуктовая приёмка R5 требует заданий Jenkins и отдельного исполнителя, привязанных репозиториев и тестовых данных по зафиксированному SHA, регистрации запусков, worker и адаптера Hermes для анализа и публикации.
