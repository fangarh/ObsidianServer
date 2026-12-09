async function get(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function showMap() {
  const params = new URLSearchParams(location.search);
  const revisionId = params.get("revisionId");
  const projects = await get("/projects");
  for (const project of projects) {
    const link = document.createElement("a");
    link.href = `/?projectId=${encodeURIComponent(project.id)}`;
    link.textContent = project.name;
    document.querySelector("#projects").append(link);
  }
  const projectId = params.get("projectId") ?? projects[0]?.id;
  if (!projectId) throw new Error("Список доступных проектов пуст");
  const url = `/projects/${encodeURIComponent(projectId)}/documents/architecture`;
  const revisionQuery = revisionId ? `?revisionId=${encodeURIComponent(revisionId)}` : "";
  const [revision, comments] = await Promise.all([get(url + revisionQuery), get(url + "/comments")]);
  document.querySelector("#title").textContent = revision.markdown.match(/^# (.+)/m)?.[1] ?? revision.key;
  document.querySelector("#status").textContent = `Редакция ${revision.id}`;
  if (revisionId) {
    const current = document.querySelector("#current");
    current.href = `/?projectId=${encodeURIComponent(projectId)}`;
    current.hidden = false;
  }
  const diagram = revision.markdown.match(/^```mermaid\r?\n([\s\S]*?)^```$/m)?.[1];
  if (!diagram) throw new Error("Блок Mermaid отсутствует");
  window.mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "dark", htmlLabels: false });
  document.querySelector("#diagram").innerHTML = (await window.mermaid.render("bookreader-flow", diagram)).svg;
  const links = [
    ["#kotlin", /\[Демообъявление Kotlin\]\((\/demo\/kotlin\/[a-f0-9]{40}\/ReaderActivity\.kt#L[1-9]\d*)\)/],
    ["#bookreader-kotlin", /\[ReaderActivity\]\((https:\/\/github\.com\/fangarh\/BookReader\/blob\/[^\s)]+)\)/],
  ];
  for (const [selector, pattern] of links) {
    const href = revision.markdown.match(pattern)?.[1];
    if (!href) continue;
    const link = document.querySelector(selector);
    link.href = href;
    link.hidden = false;
  }
  for (const { body, anchor } of comments) {
    const item = document.createElement("li");
    const old = document.createElement("a");
    old.textContent = "Редакция замечания";
    old.href = `/?projectId=${encodeURIComponent(projectId)}&revisionId=${encodeURIComponent(anchor.revisionId)}`;
    const quote = anchor.section ? ` «${anchor.section.quote}» ` : " ";
    item.append(body + quote, old);
    document.querySelector("#comments").append(item);
  }
}

showMap().catch((error) => {
  document.querySelector("#status").textContent = `Карта недоступна (${error.message})`;
});
