const BOOK_COMMIT = '1'.repeat(40);
const BOOK_SOURCE = 'https://example.invalid/demo/reader/blob/' + BOOK_COMMIT + '/';
const source = (label, file, line) => ({
  label, href: BOOK_SOURCE + 'app/src/main/java/dev/bookreader/' + file + '#L' + line,
});

const DOCUMENTS = {
  overview: 'Обзор',
  requirements: 'ТЗ',
  architecture: 'Архитектура',
  roadmap: 'Роадмап',
  comments: 'Замечания',
};

const PROJECTS = [
  {
    id: 'bookreader', title: 'BookReader', mark: 'B', color: 'teal',
    description: 'Android-читалка с офлайн-чтением и синхронизацией замечаний.',
    status: 'В работе',
    revision: BOOK_COMMIT.slice(0, 7),
    architecture: 'Устройство приложения, состав модулей и их взаимодействие.',
    facts: ['Книга открывается из проверенного локального снимка.', 'Позиция чтения и черновики сохраняются между запусками.'],
    decisions: ['Снимок привязан к конкретному коммиту.', 'Замечание и задание на отправку сохраняются в общей транзакции.'],
    plans: ['Проверить полный офлайн-сценарий замечаний на устройстве.', 'Сверить критерии приёмки первой версии.'],
    components: [
      { id: 'android', name: 'Android', kind: 'Интерфейс', summary: 'Экран чтения открывает выбранный снимок и передаёт действия читателя модели экрана.',
        links: [source('ReaderActivity', 'reader/ReaderActivity.kt', 34), source('ReaderViewModel', 'reader/ReaderViewModel.kt', 32)] },
      { id: 'reading', name: 'Чтение', kind: 'Снимок и позиция', summary: 'Движок открывает выбранную редакцию книги и восстанавливает позицию чтения.',
        links: [source('ReadingSessionController.open()', 'reader/ReadingSessionController.kt', 13), source('BookRepository.load()', 'book/BookRepository.kt', 86)] },
      { id: 'room', name: 'Room', kind: 'Локальные данные', summary: 'Хранит позицию, черновики, замечания и очередь отправки. Редакция замечания и задание очереди сохраняются вместе.',
        links: [source('ReaderDatabase', 'storage/ReaderDatabase.kt', 14), source('NoteRepository.commit()', 'notes/NoteRepository.kt', 37)] },
      { id: 'queue', name: 'Очередь замечаний', kind: 'Фоновая отправка', summary: 'Синхронизация обрабатывает накопленные операции для выбранного репозитория и учитывает конфликты редакций.',
        links: [source('SyncEngine.synchronize()', 'sync/SyncEngine.kt', 51), source('SyncExecution.run()', 'sync/SyncExecution.kt', 23)] },
      { id: 'github', name: 'GitHub', kind: 'Внешний источник', summary: 'Источник зафиксированных версий книги и место обмена замечаниями.',
        links: [source('GitHubRepositoryClient', 'github/GitHubRepositoryClient.kt', 23), source('SnapshotActivationService.activate()', 'book/SnapshotActivationService.kt', 42)] },
    ],
    flows: [
      ['Android', 'Чтение', 'Действия читателя и открытие выбранной редакции'],
      ['Чтение', 'Room', 'Позиция и состояние сеанса'],
      ['Room', 'Очередь замечаний', 'Сохранённые операции на отправку'],
      ['Очередь замечаний', 'GitHub', 'Файлы замечаний и редакции'],
    ],
    sources: [
      { label: 'Спецификация в репозитории', href: BOOK_SOURCE + 'docs/PRODUCT.md' },
      { label: 'План в репозитории', href: BOOK_SOURCE + 'docs/PLAN.md' },
    ],
    exampleComment: 'Уточнить, какие данные сохраняются при перезапуске приложения без сети.',
  },
  {
    id: 'portal', title: 'Портал задач', mark: 'П', color: 'blue',
    description: 'Пример проекта для координации задач нескольких команд.',
    status: 'Пример', revision: 'Демо',
    architecture: 'Путь от заявки пользователя до карточки и уведомления команды.',
    facts: ['В примере заявка преобразуется в карточку команды.'],
    decisions: ['Уведомления доставляются после сохранения карточки.'],
    plans: ['Определить сценарий согласования заявок.'],
    components: [
      { id: 'ui', name: 'Портал', kind: 'Интерфейс', summary: 'Принимает заявки и показывает состояние карточки.', links: [] },
      { id: 'api', name: 'API задач', kind: 'Сервис', summary: 'Проверяет поля заявки и определяет команду.', links: [] },
      { id: 'store', name: 'Карточки', kind: 'Хранилище', summary: 'Хранит связь между заявкой и её исполнителем.', links: [] },
      { id: 'notify', name: 'Уведомления', kind: 'Доставка', summary: 'Передаёт команде информацию о назначении заявки.', links: [] },
    ],
    flows: [['Портал', 'API задач', 'Заявка'], ['API задач', 'Карточки', 'Проверенные поля заявки'], ['Карточки', 'Уведомления', 'Событие назначения']],
    sources: [],
  },
  {
    id: 'gateway', title: 'Шлюз событий', mark: 'Ш', color: 'violet',
    description: 'Пример проекта маршрутизации событий между сервисами.',
    status: 'Пример', revision: 'Демо',
    architecture: 'Приём, проверка и доставка события подписчикам.',
    facts: ['В примере каждое событие получает идентификатор.'],
    decisions: ['Доставка опирается на сохранённое событие.'],
    plans: ['Согласовать порядок повторной доставки.'],
    components: [
      { id: 'ingest', name: 'Приём', kind: 'Вход', summary: 'Принимает событие от источника.', links: [] },
      { id: 'validate', name: 'Проверка', kind: 'Контракт', summary: 'Проверяет формат и обязательные поля.', links: [] },
      { id: 'log', name: 'Журнал', kind: 'Хранилище', summary: 'Записывает событие с идентификатором доставки.', links: [] },
      { id: 'dispatch', name: 'Маршрутизация', kind: 'Доставка', summary: 'Передаёт событие зарегистрированным подписчикам.', links: [] },
    ],
    flows: [['Приём', 'Проверка', 'Входящее событие'], ['Проверка', 'Журнал', 'Проверенное событие'], ['Журнал', 'Маршрутизация', 'Запись для доставки']],
    sources: [],
  },
];
