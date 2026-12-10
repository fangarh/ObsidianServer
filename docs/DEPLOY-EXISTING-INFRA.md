# Развёртывание «Памяти проектов» в действующем контуре

Инструкция для администратора Linux-площадки и сопровождающего первого проекта. Она относится к выпуску `a6f64073e9b2c16ade68bda91fedec045a66add9`, проверенному с PostgreSQL 19 и миграциями 001–026. На выделенном узле платформы запускаются веб-шлюз, API, закрытый шлюз worker и один worker на каждый подключённый профиль. Используются действующие Hermes, Qwen, Jenkins и Gitea. Для базы предусмотрена отдельная БД на существующем PostgreSQL или экземпляр, выделенный администратором СУБД. Для входа используется корпоративный OIDC.

## 1. Адреса и доступы

В примерах `example.org` обозначает адреса вашего контура. Подготовьте запись DNS портала и сетевой доступ к перечисленным адресам. Выпуск собран для Linux amd64 с Docker Compose v2.

| Соединение | Адрес в примере и доступ |
| --- | --- |
| Браузер и агент Jenkins → портал | `https://memory.example.org`, TCP 443. Веб-интерфейс, `/auth/`, `/api/` и проверка готовности. |
| Сервер платформы → PostgreSQL | `db.example.org:5432`, TLS с проверкой имени. Отдельная база и роль приложения. |
| Браузер и сервер платформы → IdP | `https://id.example.org/realms/engineering`. Серверу нужны Discovery, token endpoint и JWKS, браузеру нужна страница входа. |
| Сервер платформы → Gitea | `https://git.example.org`. API метаданных читает приватные репозитории в пределах доступа служебной учётной записи. |
| Узел синхронизации зеркала и агент Jenkins → Gitea | Канонический HTTPS Git URL. Отдельные полномочия только на чтение к нужным репозиториям. |
| Worker → внутренний шлюз | `https://worker-api.memory.example.org:8643`. Это DNS-псевдоним внутри сети Compose, порт на хосте отсутствует. |
| Сервер и worker → Hermes | `https://hermes.example.org/v1/chat/completions`, Bearer-токен API Hermes. Hermes использует свой рабочий маршрут к Qwen. |

На хосте опубликуйте только HTTPS-порт портала на адресе внутренней сети, доступном нужным пользователям и Jenkins. Сертификат портала должен покрывать `memory.example.org`, сертификат worker-шлюза — `worker-api.memory.example.org`. В `ca/roots.pem` включите доверенные УЦ IdP, Gitea, PostgreSQL, Hermes и двух шлюзов, если они используют разные цепочки. При наличии корпоративного балансировщика направьте трафик на HTTPS шлюза с проверкой сертификата и сохранением имени портала. Пользовательский адрес в `APP_ORIGIN` и callback OIDC оставьте теми, которые видит браузер.

## 2. Подготовка выпуска, базы и IdP

В каталоге поставки сверьте контрольные суммы с принятым экземпляром манифеста. Загрузите готовые образы. Сравнение ниже проверяет четыре образа, используемых в этой схеме.

```bash
sha256sum -c SHA256SUMS
docker load -i docker-images.tar.gz

revision=$(cat REVISION)
for image in "obsidian-r5-server:$revision" "obsidian-r5-gateway:$revision" \
             "obsidian-r5-worker:$revision" node:24.18.0-bookworm-slim; do
  expected=$(awk -v image="$image" '$1 == image { print $2 }' image-ids.txt)
  test -n "$expected"
  test "$(docker image inspect --format '{{.Id}}' "$image")" = "$expected" || exit 1
done
```

Попросите администратора PostgreSQL создать пустую базу `obsidian` и отдельную роль `obsidian_app` с правами владельца этой БД. Сервер применяет миграции при старте и пишет в эту схему. В административной сессии `psql` на существующем сервере выполните следующее.

```sql
CREATE ROLE obsidian_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
\password obsidian_app
CREATE DATABASE obsidian OWNER obsidian_app TEMPLATE template0 ENCODING 'UTF8';
```

Подготовьте подключение приложения с `sslmode=verify-full` и ограничьте доступ к БД адресами узлов платформы. Для обновления используйте существующую БД платформы по процедуре из раздела 9. База сборки Jenkins и БД Gitea имеют отдельные назначения.

В IdP создайте конфиденциальный клиент, например `obsidian-platform`. Разрешите Authorization Code с PKCE S256 и `client_secret_basic`. Зарегистрируйте точный redirect URI `https://memory.example.org/auth/callback`. Запишите `issuer` из Discovery, идентификатор клиента, секрет и точный `sub` первого администратора из ID-токена этого клиента. Платформа определяет пользователя по паре `issuer`/`sub`.

Для Gitea подготовьте служебный токен API с `read:repository` и доступом к разрешённым приватным репозиториям. Используйте постоянный `R32_GITEA_INSTANCE_ID`, например `corp-git`. При повторном подключении того же экземпляра сохраняйте это значение. `R32_GITEA_BASE_URL` должен совпадать с канонической веб-базой Gitea, включая префикс установки, если он есть. Имя хоста должно отличаться от имени портала. [Gitea API и токены](https://docs.gitea.com/development/api-usage/)

## 3. Каталог платформы и Compose

Пример каталога `/srv/obsidian-platform`. Скопируйте `relay.mjs` из `deploy/r5-closed/` точного снимка выпуска. Поместите в `catalog/sources.json` пустой массив `[]` до подключения первого репозитория.

```text
/srv/obsidian-platform/
  compose.yaml
  .env                      # Несекретные параметры Compose
  server.env                # DSN БД и параметры OIDC
  relay.mjs                 # deploy/r5-closed/relay.mjs
  ca/roots.pem
  gateway-tls/server.pem
  gateway-tls/server.key
  worker-tls/server.pem
  worker-tls/server.key
  catalog/sources.json
  catalog/repos/
  secrets/gitea-api.token
  secrets/hermes.token
  secrets/workflows.token   # Появится после выдачи гранта
  secrets/integrations.token
```

Перед запуском проверьте доступ сервисного UID контейнера к смонтированным PEM и токенам. Штатные образы сервера, шлюза и worker работают от `node` (UID 1000 внутри контейнера). Учитывайте отображение UID в rootless Docker. На хосте доступ к `server.env`, приватным ключам и файлам токенов предоставляется только оператору и нужным процессам. Приватные ключи и секреты передавайте через хранилище секретов контура или защищённые файлы. Каждый токен храните одной строкой. Каталог `catalog/` монтируется только в сервер и только для чтения.

Создайте `.env` в каталоге Compose.

```dotenv
PM_RELEASE=a6f64073e9b2c16ade68bda91fedec045a66add9
PM_APP_ORIGIN=https://memory.example.org
PM_BIND_IP=192.0.2.10
PM_HTTPS_PORT=443
PM_HERMES_URL=https://hermes.example.org/v1/chat/completions
PM_HERMES_MODEL=hermes-agent
```

Замените `PM_BIND_IP` адресом интерфейса узла. `PM_APP_ORIGIN` содержит фактический пользовательский HTTPS-origin без пути. Если публичный порт отличается от 443, включите его в origin и redirect URI. В `PM_HERMES_MODEL` укажите идентификатор модели, который принимает и возвращает API Hermes. Пример `hermes-agent` соответствует проверенной конфигурации платформы.

Сформируйте защищённый `server.env` из шаблона. При формировании подставьте пароль вместо `${PM_DB_PASSWORD_URI}`. Спецсимволы пароля кодируйте для URI.

```dotenv
DATABASE_URL=postgresql://obsidian_app:${PM_DB_PASSWORD_URI}@db.example.org:5432/obsidian?sslmode=verify-full&sslrootcert=/run/obsidian-ca/roots.pem
OIDC_ISSUER=https://id.example.org/realms/engineering
OIDC_CLIENT_ID=obsidian-platform
OIDC_CLIENT_SECRET=REPLACE_WITH_CLIENT_SECRET
R32_GITEA_INSTANCE_ID=corp-git
R32_GITEA_BASE_URL=https://git.example.org
R5_RESEARCH_CONTEXT_BYTES=24000
```

`compose.yaml` запускает только компоненты платформы. Внутренний шлюз использует штатный relay выпуска. Worker-сервисы отложены до выдачи грантов.

```yaml
name: obsidian-platform

x-policy: &policy
  pull_policy: never
  restart: unless-stopped
  security_opt:
    - no-new-privileges:true
  logging:
    options:
      max-size: "10m"
      max-file: "3"

x-hermes: &hermes
  NODE_EXTRA_CA_CERTS: /run/obsidian-ca/roots.pem
  R5_HERMES_URL: ${PM_HERMES_URL:?Set PM_HERMES_URL}
  R5_HERMES_MODEL: ${PM_HERMES_MODEL:?Set PM_HERMES_MODEL}
  R5_HERMES_TOKEN_FILE: /run/secrets/hermes.token

x-worker: &worker
  <<: *policy
  image: obsidian-r5-worker:${PM_RELEASE:?Set PM_RELEASE}
  profiles: [ci]
  networks: [worker, model-egress]
  stop_grace_period: 11m
  depends_on:
    server:
      condition: service_healthy
    worker-api:
      condition: service_started

x-worker-env: &worker-env
  <<: *hermes
  R5_PLATFORM_URL: https://worker-api.memory.example.org:8643
  R5_WORKER_TOKEN_FILE: /run/secrets/worker.token

services:
  server:
    <<: *policy
    image: obsidian-r5-server:${PM_RELEASE:?Set PM_RELEASE}
    env_file: [server.env]
    environment:
      <<: *hermes
      APP_ORIGIN: ${PM_APP_ORIGIN:?Set PM_APP_ORIGIN}
      HOST: 0.0.0.0
      PORT: "3000"
      R1_GITEA_TOKEN_FILE: /run/secrets/gitea-api.token
      R5_ANALYSIS_SOURCES_FILE: /catalog/sources.json
    networks: [web]
    stop_grace_period: 9m
    volumes:
      - ./ca:/run/obsidian-ca:ro
      - ./catalog:/catalog:ro
      - ./secrets/gitea-api.token:/run/secrets/gitea-api.token:ro
      - ./secrets/hermes.token:/run/secrets/hermes.token:ro
    healthcheck:
      test: [CMD, node, -e, "fetch('http://127.0.0.1:3000/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 5s
      timeout: 4s
      retries: 18

  gateway:
    <<: *policy
    image: obsidian-r5-gateway:${PM_RELEASE:?Set PM_RELEASE}
    environment:
      APP_ORIGIN: ${PM_APP_ORIGIN:?Set PM_APP_ORIGIN}
      R2_CHECK_PROJECT_PAGE_ACCESS: "true"
    networks: [web]
    depends_on:
      server:
        condition: service_healthy
    ports:
      - "${PM_BIND_IP:?Set PM_BIND_IP}:${PM_HTTPS_PORT:-443}:8443"
    volumes:
      - ./gateway-tls:/r1-tls:ro

  worker-api:
    <<: *policy
    image: node:24.18.0-bookworm-slim
    user: node
    command: [node, /relay.mjs, worker]
    networks:
      web: {}
      worker:
        aliases: [worker-api.memory.example.org]
    depends_on:
      server:
        condition: service_healthy
    volumes:
      - ./worker-tls:/tls:ro
      - ./relay.mjs:/relay.mjs:ro

  worker-workflows:
    <<: *worker
    environment: *worker-env
    volumes:
      - ./ca:/run/obsidian-ca:ro
      - ./secrets/hermes.token:/run/secrets/hermes.token:ro
      - ./secrets/workflows.token:/run/secrets/worker.token:ro

  worker-integrations:
    <<: *worker
    environment: *worker-env
    volumes:
      - ./ca:/run/obsidian-ca:ro
      - ./secrets/hermes.token:/run/secrets/hermes.token:ro
      - ./secrets/integrations.token:/run/secrets/worker.token:ro

networks:
  web: {}
  worker:
    internal: true
  model-egress: {}
```

Если измените имя `worker-api.memory.example.org`, поменяйте одновременно SAN, псевдоним Compose и `R5_PLATFORM_URL`. В рабочем контуре маршруты API worker остаются внутри его сети. Для конфигурации без MCP оставьте `R41_LOCAL_MCP` и `R41_MCP_TRUSTED_PROXY_ADDRESS` незаданными. Настройки тестовых фикстур и флаг `R5_DISPOSABLE_HTTP` используются в локальных проверочных профилях. [Справочник Compose](https://docs.docker.com/reference/compose-file/services/)

## 4. Первый запуск и регистрация проекта

В каталоге Compose выполните команды. На обновляемой базе сначала создайте копию по разделу 9.

```bash
docker compose config --quiet
docker compose run --rm --no-deps server npm run migrate
docker compose up -d --wait --no-build --pull never server gateway worker-api
docker compose ps
curl --fail --silent --show-error --cacert ca/roots.pem \
  https://memory.example.org/health/ready
```

Ожидаемый ответ — `{"status":"ready"}`. Проверьте `SELECT version, name FROM schema_migrations ORDER BY version;` в БД платформы. Последняя запись выпуска — `26`, `026-documentation-step-prompts.sql`. Миграции сверяют историю и контрольные суммы каждого применённого SQL-файла.

Назначьте первого администратора из операторского доступа к контейнеру. Укажите точный `sub` пользователя для приложения. Повтор с той же парой безопасен. Если первый администратор уже назначен, команда под другой парой завершится отказом.

```bash
docker compose exec -T server npm run bootstrap-admin -- \
  'https://id.example.org/realms/engineering' 'REPLACE_WITH_OIDC_SUB'
```

Зайдите в портал под первым администратором. Первый сопровождающий тоже должен зайти, чтобы появился его UUID. В его активной сессии `GET /api/v1/session` показывает `userId`. В «Правах доступа» администратора зарегистрируйте Gitea-проект по каноническому локатору `engineering/sample` и UUID сопровождающего. Для регистрации через API из авторизованной сессии отправьте `POST /api/v1/projects` и передайте следующие поля.

```json
{
  "provider": "gitea",
  "locator": "engineering/sample",
  "maintainerUserId": "11111111-1111-4111-8111-111111111111"
}
```

Ответ содержит `id` проекта и объект `repository`. Запишите `repository.repositoryId` и `repository.defaultBranch`. Идентификатор репозитория имеет вид `corp-git:42`. Для вызовов с изменением данных используйте свой origin и действующую сессию. При проверке ролей сопровождающий выдаёт доступ тестовому читателю. Администратор платформы получает доступ к содержимому проекта через членство в нём. [Доступ, регистрация и ошибки Gitea](R1-ACCESS.md)

## 5. Git-зеркало и профиль анализа

Создайте bare-зеркало под учётной записью оператора sync-задачи. Команды для `main` приведены для нового каталога. Настройте доверие к CA и HTTPS credential helper или `GIT_ASKPASS` до первого `fetch`.

```bash
git init --bare /srv/obsidian-platform/catalog/repos/sample.git
git --git-dir=/srv/obsidian-platform/catalog/repos/sample.git remote add origin \
  https://git.example.org/engineering/sample.git
git --git-dir=/srv/obsidian-platform/catalog/repos/sample.git \
  -c http.followRedirects=false fetch --no-tags origin refs/heads/main:refs/heads/main
git --git-dir=/srv/obsidian-platform/catalog/repos/sample.git rev-parse refs/heads/main
```

В `catalog/sources.json` пропишите точный идентификатор из регистрации и пути, которые доступны индексатору и модели. Укажите путь `gitDir` внутри контейнера. Используйте полную историю разрешённой ветки для `refresh` и сохраняйте объекты ранее утверждённых снимков.

```json
[
  {
    "provider": "gitea",
    "repositoryId": "corp-git:42",
    "gitDir": "/catalog/repos/sample.git",
    "paths": ["src", "frontend/src", "docs"],
    "publishKeys": []
  }
]
```

После изменения каталога источников выполните `docker compose restart server` и дождитесь `ready`. Обновлять ref в уже подключённом зеркале можно при работающем сервере. Проверьте доступ от имени контейнера.

```bash
docker compose exec -T server git --git-dir=/catalog/repos/sample.git \
  rev-parse --verify 'refs/heads/main^{commit}'
```

Синхронизация зеркала должна закончиться перед отправкой Jenkins-запуска. Gitea, зеркало и Jenkins должны видеть один полный SHA одной ветки. При расхождении повторите сверку головы и зарегистрируйте актуальный снимок. Синхронизация выполняется отдельной задачей оператора или узлом, которому предоставлена запись в каталог зеркала. Команда регистрации в Jenkins сама проверяет Gitea. [Политика источников и грантов](R5-CI.md)

## 6. Jenkins и гранты worker

Для каждого подраздела создайте отдельное задание на действующем Jenkins с Linux-агентом, где есть Git, Bash и Node.js 24. Разместите `deploy/r5-ci/analysis.sh` из этого выпуска в каталоге агентских скриптов с доступом на чтение. Задание **регистрации анализа** выполняет `analysis.sh` и сохраняет `out/registration.json`. Задание **сборки выпуска** использует `product.sh` и отдельную тестовую БД. Запуск сборки нужен при повторной упаковке платформы. [Задания CI](R5-CI.md)

| Задание Jenkins | `R5_ANALYSIS_PROFILE` | Ключ документа для гранта worker |
| --- | --- | --- |
| `pm-sample-workflows` | `hermes-documentation-workflows.v2` | `documentation/workflows` |
| `pm-sample-integrations` | `hermes-documentation-integrations.v2` | `documentation/integrations` |

В этой версии `JOB_NAME` принимает буквы, цифры, точку, дефис и подчёркивание. Примеры используют корневые задания Jenkins. `logBase` должен совпадать с фактическим началом `BUILD_URL`, включая путь экземпляра Jenkins и завершающий `/`. API проверяет точное равенство `BUILD_URL = logBase + BUILD_NUMBER + "/"`.

В активной сессии сопровождающего отправьте два запроса `POST /api/v1/projects/{projectId}/ci-grants`, по одному на каждое действие. Пример ниже выдаёт гранты для сценариев.

```json
{
  "action": "register",
  "profileVersion": "hermes-documentation-workflows.v2",
  "expiresInSeconds": 86400,
  "scope": {
    "job": "pm-sample-workflows",
    "logBase": "https://ci.example.org/job/pm-sample-workflows/",
    "ref": "refs/heads/main",
    "modes": ["bootstrap", "refresh"]
  }
}
```

```json
{
  "action": "work",
  "profileVersion": "hermes-documentation-workflows.v2",
  "expiresInSeconds": 86400,
  "scope": {
    "targets": [{
      "key": "documentation/workflows",
      "kind": "documentation",
      "publish": false,
      "researchHints": ["RegistrationController.Create", "CreateRegistrationHandler"]
    }]
  }
}
```

Подсказки замените проверенными путями или символами вашего проекта. Повторите для интеграций с их именем задания, профилем и ключом. API возвращает `id`, `expiresAt` и токен при создании. Сохраните `register` (`pmci_…`) как **Secret file** задания Jenkins, а `work` (`pmcw_…`) — как соответствующий файл `/srv/obsidian-platform/secrets/`. Эти гранты действуют до 24 часов. Запланируйте выдачу новых грантов до истечения, обновление Secret file и пересоздание контейнера нужного worker. Сохраняйте исходный грант регистрации активным до завершения связанных запусков, включая возможное возобновление. У завершённого задания история поддерживается отдельно. [Jenkins Credentials Binding](https://www.jenkins.io/doc/pipeline/steps/credentials-binding/)

Задайте параметры `pm-sample-workflows` по таблице.

| Параметр | Пример |
| --- | --- |
| `ANALYSIS_SHA` | Полный SHA из согласованной синхронизации Gitea и зеркала. |
| `ANALYSIS_MODE` | `bootstrap` для первого запуска, `refresh` для последующего анализа. |
| `R5_ANALYSIS_GIT_URL` | `https://git.example.org/engineering/sample.git` |
| `R5_ANALYSIS_REPOSITORY_ID` | `corp-git:42` |
| `R5_ANALYSIS_PROJECT_ID` | UUID проекта платформы. |
| `R5_ANALYSIS_REF` | `refs/heads/main` |
| `R5_ANALYSIS_PROFILE` | `hermes-documentation-workflows.v2` |
| `R5_PLATFORM_URL` | `https://memory.example.org` |
| `R5_REGISTER_TOKEN_FILE` | Переменная привязки Jenkins Secret file для `register`. |
| `NODE_EXTRA_CA_CERTS`, `GIT_SSL_CAINFO` | Доверенный PEM на агенте для платформы и Gitea. |
| `GIT_ASKPASS` | Путь к помощнику Git, привязанному к credentials только на чтение. |

Из сборочного шага вызовите `bash /opt/obsidian-ci/analysis.sh`, где `/opt/obsidian-ci` — каталог скриптов этого выпуска на агенте. `JOB_NAME`, `BUILD_NUMBER`, `BUILD_URL` и `WORKSPACE` предоставляет Jenkins. Архивируйте `out/registration.json` в пределах доступа проекта. Квитанция подтверждает регистрацию запуска. Состояние генерации и результат смотрите в портале. Для автостарта подключите утверждённый trigger изменения основной ветки после синхронизации зеркала.

Запустите workers после выдачи грантов.

```bash
docker compose --profile ci up -d --no-build --pull never worker-workflows worker-integrations
docker compose logs --tail 50 worker-workflows worker-integrations
```

Один worker читает один файл гранта. Для дополнительного проекта или профиля создайте отдельный экземпляр сервиса с соответствующим `work`-токеном. Для «Описания» и «Архитектуры» можно аналогично подключить `hermes-repository.v2` с целями `overview` и `architecture` по согласованным ключам проекта. Откройте «Промпты платформы», чтобы отредактировать и активировать инструкции для анализа и двух подразделов. Версия фиксируется при регистрации. Повтор проекта, режима, SHA и профиля возвращает прежний запуск, включая закреплённый промпт. [Профили и настройки промптов](R2-PROMPTS.md#промпты-документации)

## 7. Проверка Hermes и сквозной пуск

Существующий HTTPS-адрес Hermes должен принимать непотоковый `POST /v1/chat/completions` с Bearer-токеном API Hermes. Клиент передаёт `Idempotency-Key` и `X-Hermes-Session-Id`, ожидает ответ `chat.completion`, тот же идентификатор сессии в заголовке, заявленную модель и `finish_reason: stop`. Прокси сохраняет заголовки в обе стороны. Полный таймаут клиента платформы составляет 480 секунд. Внешний TLS-прокси на пути к Hermes должен позволять ответу дойти до этого срока. Qwen остаётся за рабочим маршрутом Hermes.

Для проверки из контейнера API, где уже установлен штатный клиент, выполните короткий запрос. Команда читает путь к ключу из окружения и выводит только результат проверки.

```bash
docker compose exec -T server node --import tsx --input-type=module - <<'JS'
import { randomUUID } from 'node:crypto';
import { connectHermes, readHermesConfig } from '../worker/src/analysis/HermesClient.ts';
const config = readHermesConfig(process.env);
if (!config) throw new Error('Hermes configuration is missing');
const client = await connectHermes(config);
const answer = await client.complete(randomUUID(), 'Reply with PM_DEPLOY_OK only.', 'Connectivity check.');
console.log({ hermesContract: 'ok', testReply: answer.text.trim() === 'PM_DEPLOY_OK' });
JS
```

Затем проведите проверку на одном разрешённом тестовом проекте.

1. Войдите под сопровождающим. Убедитесь, что читатель видит только назначенные проекты, а неизвестный и чужой проект возвращают одинаковый `404`.
2. Сверьте SHA Gitea и зеркала, зарегистрируйте одно задание `bootstrap`, проверьте `out/registration.json` и статус в «Запусках документации».
3. Дождитесь обоих шагов профиля v2. Откройте предложение. Сверьте цитаты и хотя бы одну цепочку от входа до записи или действия. После сбоя активного профиля проверьте «Продолжить» при действующем гранте регистрации и том же SHA.
4. Опубликуйте проверенную страницу и откройте её под читателем. Обновите снимок небольшой контролируемой правкой и повторите тест с `refresh`.
5. Проверьте исходники, версию промпта, видимость страницы, историю редакций и результат при отказе модели. Ранее опубликованная страница должна остаться доступной после отказа.

Режим выпуска с выключенным MCP сохраняет CI-предложения для сопровождающего. Для публикации проверенного текста в этом режиме сопровождающий читает точную предложенную редакцию и сохраняет новый документ через `PUT /api/v1/projects/{projectId}/documents/{key}`. Для ключа с `/` используйте URL-кодирование сегмента. Из предложения переносите только доказательства, которые подтвердили при проверке. Для первой публикации используйте эти поля.

```json
{
  "expectedRevisionId": null,
  "kind": "documentation",
  "origin": "manual",
  "state": {"role": "fact", "verification": "verified"},
  "markdown": "# Сценарии и бизнес-правила\n\nПроверенный текст.",
  "sources": [],
  "codeSymbols": []
}
```

Для существующего документа передайте `expectedRevisionId` прочитанной текущей редакции. При `409` перечитайте и заново согласуйте изменения. Ручная публикация создаёт самостоятельную редакцию. Сравнение `refresh` с точной CI-базой появится только у редакций с сохранённой связью с принятым CI-предложением или подтверждённой CI-проверкой. [API редакций](R2-API.md) · [Что служит базой сравнения](R5-CI.md#регистрация-и-выполнение)

## 8. Диагностика в эксплуатации

| Что видно | Куда смотреть |
| --- | --- |
| `/health/ready` даёт 503 или API перезапускается | `docker compose logs server`, доступ к PostgreSQL, доверие к УЦ, права роли, история `schema_migrations`, наличие файлов ключей и валидность `sources.json`. |
| Вход OIDC не завершается | Точное совпадение `issuer` и callback, клиентский секрет, PKCE S256, время на узлах, DNS и CA IdP, `APP_ORIGIN` и HTTPS-схема внешнего запроса. |
| Регистрация Gitea даёт 422 или 503 | Имя и регистр `owner/repo`, канонический URL Gitea, `full_name`, `html_url`, область токена, права служебной учётной записи и CA. API обращается к Gitea без перенаправлений. |
| Jenkins не получает квитанцию | Доступ агента к Git и порталу, path и имя задания, `BUILD_URL`, SHA ветки в Gitea и зеркале, привязка гранта, срок его действия. |
| Запуск остаётся в очереди | Наличие worker для точной пары «проект + профиль», его срок действия, `docker compose logs worker-workflows worker-api`, доступ к внутреннему HTTPS. |
| `source_unavailable` | Путь `gitDir` внутри server, права чтения, ref, Git-объекты, список `paths` и соответствие `repositoryId`. |
| `analysis_failed`, `analysis_timeout`, `invalid_analysis_output` | Время и ошибки в Hermes и очереди Qwen, CA, Bearer, модель, ограничения ответа и заголовок сессии. Для v2 проверьте прогресс и повторите с сохранённого шага. |
| `unverified_evidence`, пустой или неполный текст | Прочитайте план и цитаты на точном SHA. Уточните точки входа, границы `paths`, версию промпта и проверьте результат на эталоне. |

Полезно следить за задержкой очереди, долей `failed`, длительностью шагов и качеством законченных предложений. Предел `R5_RESEARCH_CONTEXT_BYTES` относится к байтам выбранных фрагментов, а не к числу токенов модели. Установленный Hermes в проверенном контуре достигал таймаута на длинной генерации. Результат с коротким ограниченным ответом подтверждён в отдельном эксперименте. Эта настройка не подключается Compose-шаблоном автоматически. [Результаты WebinarHub](DOCUMENTATION-EVAL.md#webinarhub-на-тестовом-стенде)

## 9. Обновление, резервное копирование и возврат

1. Приостановите новые задания регистрации выбранной платформы и дождитесь активных шагов. Для согласованной копии на переключение приостановите запись в портал и остановите workers. Существующие службы контура продолжают обслуживать остальные проекты.
2. Сохраните БД платформы, настройки (в защищённом хранилище), список зеркал и ref, сертификаты и манифест образов. Дампы и файлы доступа храните отдельно от репозитория и файлов поставки. Пример использует записи `pm-platform` и `pm-restore` в PostgreSQL service file и защищённый `PGPASSFILE`.

   ```bash
   umask 077
   PGSERVICE=pm-platform pg_dump --format=custom --file=obsidian-platform.dump
   sha256sum obsidian-platform.dump > obsidian-platform.dump.sha256
   pg_restore --list obsidian-platform.dump > obsidian-platform.dump.list
   ```

3. Проверьте восстановление дампа в отдельную пустую БД того же семейства PostgreSQL. `pm-restore` должен указывать на выделенную БД проверки. Используйте подходящую роль владельца.

   ```bash
   sha256sum -c obsidian-platform.dump.sha256
   PGSERVICE=pm-restore pg_restore --dbname=service=pm-restore --no-owner \
     --exit-on-error --single-transaction obsidian-platform.dump
   ```

4. Подготовьте новый образ, проверьте его на восстановленной копии схемы и проверьте сквозной сценарий. Для остановки текущих компонентов выполните `docker compose --profile ci stop`. Укажите новый `PM_RELEASE`, примените миграции новым `server` и поднимите портал, API и workers на одном SHA из манифеста. Проверьте срок действия грантов перед возвратом заданий в расписание.
5. При несовместимой схеме возврат идёт на прежние образы и совместимую восстановленную БД. Старый сервер сверяет журнал миграций и отклонит неизвестные версии. Зафиксируйте записи, созданные после резервной точки, прежде чем менять адрес рабочей БД. Проверяйте `ready`, OIDC, роли, текущие редакции и следующий CI-запуск после переключения. [pg_dump](https://www.postgresql.org/docs/19/app-pgdump.html) · [pg_restore](https://www.postgresql.org/docs/19/app-pgrestore.html)

Зафиксируйте для приёмки версию выпуска, адрес портала, номер последней миграции, проект и SHA тестовой ветки, ID запуска, ID проверенной редакции и дату успешного восстановления резервной копии. Закрытый стенд из комплекта можно использовать отдельно для локальной диагностики. [Проверка локального выпуска](R8-LOCAL.md)
