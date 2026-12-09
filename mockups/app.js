const app = document.querySelector('#app');
const view = document.body.dataset.view;
const catalogSurface = document.body.dataset.surface === 'catalog';
const page = { catalog: 'catalog.html', reader: 'reader.html', map: 'map.html' }[view];
const storageKey = 'project-memory-mockups-comments';
let comments = [];

try {
  const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
  if (Array.isArray(saved)) comments = saved;
} catch {
  // The flow still works during the current page session.
}

const icons = {
  layers: '<path d="M3 8 12 3l9 5-9 5zM3 12l9 5 9-5M3 16l9 5 9-5"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  file: '<path d="M6 3h8l4 4v14H6zM14 3v5h5M9 12h6m-6 4h6"/>',
  comment: '<path d="M20 11a7.5 7.5 0 0 1-7.5 7.5H5l1.5-3A7.5 7.5 0 1 1 20 11Z"/>',
  external: '<path d="M12 5H5v14h14v-7M13 5h6v6m0-6-9 9"/>',
  person: '<circle cx="12" cy="8" r="3"/><path d="M5 20a7 7 0 0 1 14 0"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
};

const icon = (name, size = 20) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;
const escapeText = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const url = (project, doc = 'overview', target = '') => `${page}#${project.id}/${doc}${target ? '/' + target : ''}`;
const catalogUrl = (project) => view === 'map'
  ? `projects.html${project ? '#' + project.id : ''}`
  : `${page}#projects`;
const externalLink = ({ label, href }) => `<a class="source-link" href="${href}" target="_blank" rel="noopener noreferrer"><code>${label}</code>${icon('external', 16)}</a>`;

function route() {
  const [id, doc, target] = location.hash.slice(1).split('/');
  if (catalogSurface || id === 'projects' || (!id && view === 'catalog')) return { catalog: true };
  const project = PROJECTS.find((item) => item.id === id) || PROJECTS[0];
  return { project, doc: Object.hasOwn(DOCUMENTS, doc) ? doc : 'architecture', target };
}

function masthead(state) {
  const catalogControl = view === 'map' && !state.catalog
    ? `<a class="open-catalog" href="${catalogUrl(state.project)}" data-open-catalog aria-label="Открыть список проектов в отдельном окне">Проекты${icon('external', 15)}</a>`
    : '';
  const nav = view === 'map' ? catalogControl : '<a class="all-views" href="comparison.html">Все макеты</a>';
  return `<header class="masthead">
    <a class="brand" href="${view === 'map' ? 'index.html' : catalogUrl()}">${icon('layers', 34)}<span>Память проектов</span></a>
    ${nav ? `<nav class="masthead-links" aria-label="Разделы интерфейса">${nav}</nav>` : ''}
  </header>`;
}

function catalogProject() {
  return view === 'map' ? PROJECTS.find((item) => '#' + item.id === location.hash) : PROJECTS[0];
}

function catalogRow(project) {
  return `<a href="${url(project, view === 'map' ? 'architecture' : 'overview')}" class="project-row${project.id === catalogProject()?.id ? ' recommended' : ''}">
    <span class="project-label">
      <span class="monogram ${project.color}" aria-hidden="true">${project.mark}</span>
      <span><strong>${project.title}</strong><small>${project.description}</small></span>
    </span>
    <span class="project-status"><i class="status-dot ${project.status === 'Пример' ? 'muted-dot' : ''}"></i>${project.status}</span>
    ${icon('chevron')}
  </a>`;
}

function catalogScreen() {
  const search = `<label class="catalog-search">
    ${icon('search', 23)}
    <input id="project-search" type="search" placeholder="Найти проект или документ" aria-label="Найти проект или документ" autocomplete="off">
  </label>`;
  const directory = `<section class="panel directory" aria-labelledby="directory-title">
    <h2 id="directory-title" class="${view === 'map' ? 'visually-hidden' : ''}">Доступные проекты</h2>
    <div class="directory-labels"><span>Проект</span><span>Статус</span></div>
    <div id="results" aria-live="polite">${PROJECTS.map(catalogRow).join('')}</div>
  </section>`;

  if (view === 'map') {
    return `<main class="catalog-main start-page" id="main-content">
      <header class="start-heading"><h1>Проекты</h1>${search}</header>
      ${directory}
    </main>`;
  }

  const book = PROJECTS[0];
  return `<main class="catalog-main" id="main-content">
    <h1>Проекты</h1>
    <p class="lede">Документация, архитектура и планы команд</p>
    ${search}
    <div class="catalog-columns">
      <div class="catalog-lists">
        ${directory}
        <section class="panel importance">
          <h2>Что важно сейчас</h2>
          <a class="importance-line" href="${url(book, 'roadmap')}"><span>${icon('file')}</span><div><strong>BookReader · Следующая проверка</strong><small>Полный офлайн-сценарий замечаний.</small></div></a>
          <a class="importance-line" href="${url(book, 'comments')}"><span>${icon('comment')}</span><div><strong>BookReader · Замечания</strong><small>Открыт вопрос о восстановлении данных без сети.</small></div></a>
        </section>
      </div>
      <section class="panel catalog-preview" aria-label="Обзор ${book.title}">
        <h2>${book.title}</h2>
        <p>${book.description}</p>
        <nav aria-label="Документы ${book.title}">
          ${Object.entries(DOCUMENTS).map(([key, title]) => `<a href="${url(book, key)}">${key === 'overview' ? 'Обзор проекта' : title}</a>`).join('')}
        </nav>
        <a class="button primary wide" href="${url(book)}">Открыть проект</a>
      </section>
    </div>
  </main>`;
}

function tree(project, doc) {
  return `<aside class="tree">
    ${view === 'map' ? `<div class="tree-project"><span class="monogram ${project.color}" aria-hidden="true">${project.mark}</span><h2>${project.title}</h2></div>` : `<h2><a href="${catalogUrl()}">Проекты</a></h2>
    <nav class="project-tree" aria-label="Проекты">
      ${PROJECTS.map((item) => `<a href="${url(item)}"${item.id === project.id ? ' aria-current="true"' : ''}>${item.title}</a>`).join('')}
    </nav>`}
    <nav class="doc-tree" aria-label="Документы проекта">
      ${Object.entries(DOCUMENTS).map(([key, title]) => `<a href="${url(project, key)}"${key === doc ? ' aria-current="page"' : ''}>${icon(view === 'reader' ? 'chevron' : 'file', 17)}${title}</a>`).join('')}
    </nav>
  </aside>`;
}

function tabs(project, doc) {
  return `<nav class="tabs" aria-label="Разделы проекта">
    ${Object.entries(DOCUMENTS).map(([key, title]) => `<a href="${url(project, key)}"${key === doc ? ' aria-current="page"' : ''}>${title}</a>`).join('')}
  </nav>`;
}

function architectureNodes(project, selected, compact = false) {
  const nodes = compact && project.id === 'bookreader'
    ? project.components.filter((component) => component.id !== 'queue')
    : project.components;
  return `<div class="flow-nodes${compact ? ' compact-flow' : ''}" style="--node-count:${nodes.length}" aria-label="Компоненты системы">
    ${nodes.map((component) => `<a href="${url(project, 'architecture', component.id)}" class="flow-node${component.id === selected?.id ? ' selected-node' : ''}"${component.id === selected?.id ? ' aria-current="true"' : ''}>
      <strong>${compact && component.id === 'reading' ? 'Снимок книги' : component.name}</strong>${compact ? '' : `<span>${component.kind}</span>`}
    </a>`).join('')}
  </div>`;
}

function flowTable(project) {
  return `<div class="table-wrap"><table>
    <thead><tr><th scope="col">Источник</th><th scope="col">Приёмник</th><th scope="col">Что передаётся</th></tr></thead>
    <tbody>${project.flows.map((flow) => `<tr>${flow.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div>`;
}

function mapDocument(project, selected) {
  return `<section class="map-frame" id="components">
    <h2>Компоненты</h2>
    <div class="map-grid" style="--node-count:${project.components.length}">
      <div class="map-actors"><span>${icon('person', 18)}Пользователь</span><span>${icon('layers', 18)}${project.title}</span><span>${icon('person', 18)}Разработчик</span></div>
      <div class="actor-edges" aria-hidden="true"><i></i><i></i><i></i></div>
      ${architectureNodes(project, selected)}
    </div>
  </section>
  <section class="map-frame map-data" id="relationships"><h2>Данные и связи</h2>${flowTable(project)}</section>`;
}

function readerArchitecture(project, target) {
  const focused = project.components.find((component) => component.id === target);
  return `<section class="article-section" id="components">
    <h2>Карта системы</h2>
    <p>Упрощённая схема основных компонентов и потоков данных.</p>
    ${architectureNodes(project, focused, true)}
    <p>${project.id === 'bookreader' ? 'Android-клиент открывает локальный снимок книги. Room хранит состояние, черновики и очередь, а обмен замечаниями идёт через GitHub.' : project.architecture}</p>
    ${focused ? `<div class="component-detail" id="component-detail"><h3>${focused.name}</h3><p>${focused.summary}</p>${focused.links.map(externalLink).join('')}</div>` : ''}
  </section>
  <section class="article-section" id="code">
    <h2>Ключевые места в коде</h2>
    ${project.sources.length ? `<p>Точки входа и классы, на которых основано описание архитектуры.</p>
    <div class="code-rows">${project.components.map((component) => `<div><span>${component.name}</span>${component.links.slice(0, 1).map(externalLink).join('')}</div>`).join('')}</div>`
    : '<p>Для этого демонстрационного проекта используются описания компонентов схемы.</p>'}
  </section>
  <section class="article-section" id="relationships"><h2>Связи и зависимости</h2>${flowTable(project)}</section>`;
}

function bullets(lines) {
  return `<ul class="content-list">${lines.map((line) => `<li>${line}</li>`).join('')}</ul>`;
}

function projectComments(project) {
  const added = comments.filter((item) => item.project === project.id);
  if (!project.exampleComment) return added;
  return [...added, { project: project.id, doc: 'architecture', section: 'components', text: project.exampleComment, author: 'Пример замечания', revision: project.revision }];
}

function commentSection(project, item) {
  if (item.section === 'components') return 'Карта системы';
  return project.components.find((component) => component.id === item.section)?.name || DOCUMENTS[item.doc];
}

function commentCard(project, item, preview = false) {
  const doc = Object.hasOwn(DOCUMENTS, item.doc) ? item.doc : 'overview';
  const target = item.section === 'components' || project.components.some((component) => component.id === item.section) ? item.section : '';
  return `<article class="comment-card">
    <div class="comment-by"><i class="status-dot open-dot"></i><strong>${escapeText(item.author)}</strong>${!preview && item.revision ? `<span class="comment-revision">${escapeText(item.revision)}</span>` : ''}</div>
    <p>${escapeText(item.text)}</p>
    <a href="${preview ? url(project, 'comments') : url(project, doc, target)}">${preview ? 'Перейти к обсуждению' : 'К разделу «' + escapeText(commentSection(project, item)) + '»'}</a>
  </article>`;
}

function documentBody(project, doc, selected, target) {
  if (doc === 'architecture') return view === 'map' ? mapDocument(project, selected) : readerArchitecture(project, target);
  if (doc === 'overview') {
    return `<section class="article-section" id="implemented"><h2>Что реализовано</h2>${bullets(project.facts)}</section>
      <section class="article-section" id="decisions"><h2>Действующие решения</h2>${bullets(project.decisions)}</section>
      <section class="article-section" id="next"><h2>Следующий этап</h2>${bullets(project.plans)}<a href="${url(project, 'roadmap')}">Открыть роадмап</a></section>`;
  }
  if (doc === 'requirements') {
    return `<section class="article-section" id="goals"><h2>Цель и требования</h2><p>${project.description}</p>${bullets(project.decisions)}</section>
      ${project.sources[0] ? `<section class="article-section"><a href="${project.sources[0].href}" target="_blank" rel="noopener noreferrer">${project.sources[0].label} ${icon('external', 16)}</a></section>` : ''}`;
  }
  if (doc === 'roadmap') {
    return `<section class="article-section" id="planned"><h2>Запланировано</h2>${bullets(project.plans)}</section>
      ${project.sources[1] ? `<section class="article-section"><a href="${project.sources[1].href}" target="_blank" rel="noopener noreferrer">${project.sources[1].label} ${icon('external', 16)}</a></section>` : ''}`;
  }
  const results = projectComments(project);
  return `<section class="article-section" id="discussion"><h2>Обсуждение</h2>
    ${results.length ? results.map((item) => commentCard(project, item)).join('') : '<p>Пока замечаний нет.</p>'}
  </section>`;
}

function commentButton() {
  return `<button type="button" class="button primary wide comment-launch" data-comment>${icon('comment', 19)}Оставить замечание</button>`;
}

function outline(project, doc, selected) {
  if (view === 'map' && doc === 'architecture') {
    return `<aside class="inspector" aria-label="Выбранный компонент">
      <h2>${selected.name}</h2><p>${selected.summary}</p>
      ${selected.links.length ? `<section><h3>Код</h3><div class="inspector-links">${selected.links.map(externalLink).join('')}</div></section>` : ''}
      ${commentButton()}
      <a class="map-return" href="${url(project, 'architecture', 'components')}">К схеме</a>
    </aside>`;
  }
  const links = {
    architecture: [['components', 'Карта системы'], ['code', 'Ключевые места в коде'], ['relationships', 'Связи и зависимости']],
    overview: [['implemented', 'Что реализовано'], ['decisions', 'Действующие решения'], ['next', 'Следующий этап']],
    requirements: [['goals', 'Цель и требования']],
    roadmap: [['planned', 'Запланировано']],
    comments: [['discussion', 'Обсуждение']],
  }[doc];
  return `<aside class="inspector">
    <section><h2>В этом документе</h2><nav aria-label="Оглавление">
      ${links.map(([section, title]) => `<a href="${url(project, doc, section)}">${title}</a>`).join('')}
    </nav></section>
    <section><h2>Замечания</h2>
      ${projectComments(project).slice(0, 1).map((item) => commentCard(project, item, true)).join('')}
      ${commentButton()}
    </section>
  </aside>`;
}

function documentScreen(project, doc, target) {
  const selected = project.components.find((component) => component.id === target)
    || project.components.find((component) => component.id === 'room') || project.components[0];
  const title = view === 'map' && doc === 'architecture' ? 'Карта архитектуры' : DOCUMENTS[doc];
  return `<div class="doc-shell ${view === 'map' && doc === 'architecture' ? 'map-layout' : ''}">
    ${tree(project, doc)}
    <main class="document" id="main-content">
      <div class="breadcrumbs">${view === 'map' ? `<a href="index.html">Проекты</a><span>/</span><span>${project.title}</span>` : `<a href="${url(project)}">${project.title}</a><span>/</span><span>Документы</span>`}</div>
      <h1>${title}</h1>
      ${view === 'map' ? tabs(project, doc) : `<p class="doc-lede">${doc === 'architecture' ? project.architecture : project.description}</p><p class="revision">${project.revision === 'Демо' ? 'Демонстрационные данные' : 'Снимок ' + project.revision}</p>`}
      ${documentBody(project, doc, selected, target)}
    </main>
    ${outline(project, doc, selected)}
  </div>`;
}

function commentDialog(project, doc, target) {
  const component = project.components.find((item) => item.id === target);
  const sectionName = component?.name || (target === 'components' ? 'Карта системы' : DOCUMENTS[doc]);
  return `<dialog id="comment-dialog" aria-labelledby="comment-title">
    <form id="comment-form">
      <div class="dialog-heading"><h2 id="comment-title">Оставить замечание</h2><button class="icon-button" type="button" data-close aria-label="Закрыть">${icon('close')}</button></div>
      <p class="comment-context">${project.title} / ${sectionName} · ${project.revision}</p>
      <label for="comment-text">Замечание</label>
      <textarea id="comment-text" name="comment" rows="4" required maxlength="2000" autofocus></textarea>
      <p class="form-hint">Пробное замечание сохраняется в этом браузере.</p>
      <button class="button primary" type="submit">Сохранить замечание</button>
    </form>
  </dialog>`;
}

function filterProjects(query) {
  const term = query.trim().toLocaleLowerCase('ru');
  if (!term) return PROJECTS.map(catalogRow).join('');
  const matches = [];
  for (const project of PROJECTS) {
    if ([project.title, project.description, project.status].some((item) => item.toLocaleLowerCase('ru').includes(term))) {
      matches.push(catalogRow(project));
      continue;
    }
    const text = {
      overview: project.facts.join(' '),
      requirements: project.decisions.join(' '),
      architecture: [project.architecture, ...project.components.flatMap(({ name, summary }) => [name, summary])].join(' '),
      roadmap: project.plans.join(' '),
      comments: projectComments(project).map(({ text: comment }) => comment).join(' '),
    };
    for (const [doc, title] of Object.entries(DOCUMENTS)) {
      if (`${title} ${text[doc]}`.toLocaleLowerCase('ru').includes(term)) {
        matches.push(`<a class="search-match" href="${url(project, doc)}">${icon('file')}<span><strong>${project.title} · ${title}</strong></span>${icon('chevron', 17)}</a>`);
      }
    }
  }
  return matches.join('') || '<p class="empty">Ничего не найдено.</p>';
}

function render() {
  if (location.hash === '#main-content' && document.querySelector('#main-content')) return;
  const state = route();
  app.innerHTML = masthead(state) + (state.catalog
    ? catalogScreen()
    : documentScreen(state.project, state.doc, state.target) + commentDialog(state.project, state.doc, state.target));

  if (state.catalog) {
    document.querySelector('#project-search').addEventListener('input', ({ target }) => {
      document.querySelector('#results').innerHTML = filterProjects(target.value);
    });
    window.scrollTo(0, 0);
    return;
  }

  const dialog = document.querySelector('#comment-dialog');
  document.querySelector('[data-comment]').addEventListener('click', () => dialog.showModal());
  document.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  document.querySelector('#comment-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const field = document.querySelector('#comment-text');
    const text = field.value.trim();
    if (!text) {
      field.setCustomValidity('Введите текст замечания.');
      field.reportValidity();
      field.setCustomValidity('');
      return;
    }
    comments.unshift({
      project: state.project.id, doc: state.doc === 'comments' ? 'overview' : state.doc,
      section: state.target, text, author: 'Вы · пробное замечание', revision: state.project.revision,
    });
    try { localStorage.setItem(storageKey, JSON.stringify(comments)); } catch {}
    dialog.close();
    if (state.doc === 'comments') render();
    else location.hash = `${state.project.id}/comments`;
  });

  requestAnimationFrame(() => {
    const componentTarget = state.project.components.some((component) => component.id === state.target);
    const anchor = state.target && document.getElementById(state.target === 'code' ? 'code' : state.target);
    if (anchor) anchor.scrollIntoView();
    else if (componentTarget && view !== 'map') document.querySelector('#component-detail')?.scrollIntoView();
    else if (componentTarget && view === 'map' && window.innerWidth <= 1050) document.querySelector('.inspector')?.scrollIntoView();
    else window.scrollTo(0, 0);
  });
}

app.addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const link = event.target.closest('a');
  if (!link) return;

  if (link.hasAttribute('data-open-catalog')) {
    const popup = window.open(link.href, 'project-memory-catalog', 'popup,width=1120,height=800');
    if (popup) {
      event.preventDefault();
      popup.focus();
    }
    return;
  }

  const mapPath = new URL('map.html', location.href).pathname;
  if (!catalogSurface || link.origin !== location.origin || link.pathname !== mapPath || !window.opener) return;
  try {
    const opener = window.opener;
    if (opener.closed || opener.location.origin !== location.origin || opener.location.pathname !== mapPath) return;
    opener.location.assign(link.href);
    event.preventDefault();
    opener.focus();
    window.close();
  } catch {
    // A standalone catalog can navigate in its own tab.
  }
});

window.addEventListener('hashchange', render);
render();
