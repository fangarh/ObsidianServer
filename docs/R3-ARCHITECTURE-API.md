# Markdown и HTTP API архитектуры R3.1

## Формат заметки

Используйте обычный блок `mermaid`, который читается в Obsidian. Структурированная карта хранится в соседнем блоке `architecture-map` на верхнем уровне той же Markdown-заметки. Между блоками допустимы пустые строки. Для каждой схемы используется собственная карта и собственные локальные идентификаторы узлов.

````markdown
## Схема чтения

```mermaid
flowchart LR
  reader["Читалка"] --> catalog["Каталог"]
```

```architecture-map
{
  "version": 1,
  "nodes": [
    {
      "id": "reader",
      "title": "Читалка",
      "description": "Открывает сохранённые документы.",
      "links": [
        { "kind": "document", "label": "Обзор", "key": "overview" },
        { "kind": "source", "label": "Запись об объявлении", "symbol": "ReaderActivity" }
      ]
    },
    { "id": "catalog", "title": "Каталог", "links": [] }
  ]
}
```
````

Карта необязательна. `id` совпадает с Mermaid-идентификатором узла или участника и уникален внутри карты. Допустимы от 1 до 64 ASCII-символов `[A-Za-z0-9_-]`, начиная с буквы или `_`. `title`, необязательное `description` и `label` содержат обычный текст. `links` обязателен и может быть пустым. Порядок узлов и ссылок соответствует записи в JSON. В `sequenceDiagram` используйте идентификатор участника, например `reader` из `participant reader as Читалка`.

Ссылка `document` использует канонический `key` и необязательные `projectId` и `revisionId`. Без `projectId` цель находится в текущем проекте. Без `revisionId` цель выбирается из текущих опубликованных документов. Для устойчивой связи с конкретным снимком укажите UUID редакции. Ссылка `source` указывает ровно один `CodeSymbolRef` из этой же редакции по точному полю `symbol`. Объявления могут быть сопоставлены с исходниками в R3.2.

## HTTP

`GET /api/v1/projects/:projectId/documents/:key/architecture?revisionId=<uuid>` возвращает `200` и объект `ArchitectureDocument` из `@project-memory/contracts/architecture`. Ключ с `/` передаётся одним сегментом через `encodeURIComponent`. `revisionId` необязателен. Без него читается актуальная опубликованная редакция. По UUID доступны опубликованные исторические редакции и снимки архивных документов. Содержимое исходной редакции задаёт схемы и карту, а права на цели проверяются для текущей сессии. Ответ имеет `Cache-Control: no-store`.

```ts
type ArchitectureDocument = {
  projectId: string;
  key: string;
  revisionId: string;
  diagrams: {
    id: string;
    type: "flowchart" | "sequenceDiagram";
    source: string;
    line: number;
    column: number;
    mapStatus: "missing" | "invalid" | "available";
    nodes: {
      id: string;
      title: string;
      description?: string;
      links: (
        | { kind: "document"; label: string; projectId: string; key: string; revisionId: string }
        | { kind: "source"; label: string; symbol: string; verification: "unverified" | "stale" | "verified" }
      )[];
    }[];
  }[];
  issues: {
    line: number;
    code: "unsupported-diagram" | "invalid-diagram" | "diagram-too-large" | "diagram-limit" | "orphan-map" | "invalid-map";
  }[];
};
```

`id` имеет вид `diagram-1` и привязан к порядку блоков Mermaid верхнего уровня внутри этой редакции. Пропущенный блок сохраняет свой номер. Одинаковые идентификаторы узлов в двух схемах независимы. `line` и `column` указывают на открывающую ограду и отсчитываются от 1. `source` содержит текст внутри ограды. Заметка без блоков даёт пустые массивы. Mermaid исполняется только клиентским рендерером, который применяет безопасную конфигурацию и берёт кликабельные переходы из `nodes[].links`. [Настройки безопасности Mermaid](https://mermaid.js.org/config/schema-docs/config-properties-securitylevel.html)

Сервер принимает заголовки `flowchart` и `sequenceDiagram`, учитывая обычные комментарии `%%` и пустые строки перед ними. Настройки Mermaid из заметки не поддерживаются. Клиент проверяет синтаксис тела при визуализации. Обработка ограничена первыми 12 блоками Mermaid верхнего уровня и 16 000 кодовых единиц UTF-16 для текста отдельной схемы или карты. В ответе до 24 диагностик в порядке блоков. Карта содержит до 64 узлов и до 8 ссылок на узел. Поля `title` и `label` ограничены 120, `description` — 1000, `symbol` — 300 кодовыми единицами UTF-16. Некорректная или превышающая лимиты карта оставляет доступную схему с `mapStatus: "invalid"` и пустым `nodes`. Отдельные карты без схемы дают `orphan-map`.

Ответ включает только разрешённые опубликованные цели `document`. Каждая цель содержит точный UUID, выбранный сервером. Отсутствующие, закрытые и неопубликованные редакции исключаются из `links` единообразно. Для `source` ответ передаёт состояние проверки из сохранённой записи и отображается как сведения об источнике. Прямой URL к репозиторию, файлу или строкам появляется после отдельной проверки в R3.2. Неизвестные и неоднозначные записи о символе исключаются. Указания ссылок в Mermaid не становятся элементами `links`.

Без сессии ответ `401`. Скрытый и отсутствующий проекты дают общий `404 Project not found`. Отсутствующий документ и непубличная редакция дают `404 Document not found`. Некорректный параметр запроса в доступном проекте даёт `400`. Для перехода по ссылке применяются обычные маршруты чтения с повторной проверкой членства.

## Проверка

Пример HTTP-запроса из PowerShell. Токен действующей сессии хранится в `$env:PROJECT_MEMORY_SESSION`.

```powershell
$url = "http://localhost:3000/api/v1/projects/$projectId/documents/architecture%2Fbackend/architecture"
$cookie = "__Host-project_memory_session=$env:PROJECT_MEMORY_SESSION"
curl.exe --cookie $cookie $url
curl.exe --cookie $cookie --get --data-urlencode "revisionId=$revisionId" $url
```

Для автоматической проверки задайте `R31_ARCHITECTURE_TEST_DATABASE_URL` с адресом отдельной базы PostgreSQL 19 с поддерживаемой локалью UTF-8. Из `apps/server` выполните `node --import tsx --test test/architecture.test.ts`. R3.1 читает схемы и карту из редакций, сохранённых на схеме 001–009.
