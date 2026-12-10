#!/usr/bin/env python3
"""Exercise the local R1 stack from WSL using only synthetic OIDC identities."""

import argparse
import io
import json
import os
import re
import subprocess
from dataclasses import dataclass
from http.client import HTTPMessage, parse_headers
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic
from urllib.parse import parse_qs, urlencode, urljoin, urlsplit


COMPOSE_FILES = ["-f", str(Path(__file__).with_name("compose.yaml"))]
PROJECT = os.environ.get("R1_PROJECT", "obsidian-r1-local")
APP = f"https://127.0.0.1:{os.environ.get('R1_API_PORT', '39442')}"
ISSUER_HOST = "r1-oidc.localhost"
ISSUER_PORT = os.environ.get("R1_OIDC_PORT", "39443")
ISSUER = f"https://{ISSUER_HOST}:{ISSUER_PORT}"
CATALOG = "/api/v1/projects"
SESSION = "/api/v1/session"
MISSING = "00000000-0000-4000-8000-000000000099"


def compose(*args, expected=0):
    result = subprocess.run(
        ["docker", "compose", "--env-file", "/dev/null", "-p", PROJECT, *COMPOSE_FILES, *args],
        text=True, capture_output=True, timeout=60, check=False,
    )
    if result.returncode != expected:
        raise RuntimeError(f"Compose {args[0]} returned {result.returncode}: {result.stderr.strip()}")
    return result.stdout.strip()


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def origin(url):
    parsed = urlsplit(url)
    return f"{parsed.scheme}://{parsed.netloc}"


@dataclass
class Response:
    status: int
    body: bytes
    headers: HTTPMessage
    url: str

    def redirect(self):
        location = self.headers.get("location")
        require(self.status in (302, 303) and location, f"Expected redirect, received {self.status}")
        return urljoin(self.url, location)


class Browser:
    def __init__(self, directory, label):
        self.ca = directory / "ca.pem"
        self.jar = directory / f"{label}.cookies"
        self.headers = directory / f"{label}.headers"
        self.body = directory / f"{label}.body"
        self.jar.touch(mode=0o600)

    def request(self, url, method="GET", body=None, content_type=None, request_origin=None):
        require(origin(url) in (APP, ISSUER), "OIDC response redirected outside the synthetic stand")
        command = [
            "curl", "--disable", "--silent", "--show-error", "--noproxy", "*",
            "--connect-timeout", "5", "--max-time", "10", "--cacert", str(self.ca),
            "--resolve", f"{ISSUER_HOST}:{ISSUER_PORT}:127.0.0.1",
            "--cookie", str(self.jar), "--cookie-jar", str(self.jar),
            "--dump-header", str(self.headers), "--output", str(self.body),
            "--write-out", "%{http_code}",
        ]
        command.extend(["--head"] if method == "HEAD" else ["--request", method])
        if request_origin:
            command.extend(["--header", f"Origin: {request_origin}"])
        if body is not None:
            command.extend(["--header", f"Content-Type: {content_type}", "--data-binary", body])
        result = subprocess.run([*command, url], text=True, capture_output=True, check=False)
        if result.returncode:
            raise RuntimeError(f"curl failed for {method} {urlsplit(url).path}: {result.stderr.strip()}")
        raw_headers = self.headers.read_bytes().partition(b"\r\n")[2]
        return Response(int(result.stdout), self.body.read_bytes(), parse_headers(io.BytesIO(raw_headers)), url)

    def api(self, path, status=200, method="GET", data=None):
        response = self.request(APP + path, method, json.dumps(data) if data is not None else None,
                                "application/json", APP)
        expected = (status,) if isinstance(status, int) else status
        require(response.status in expected,
                f"{method} {path}: expected {status}, got {response.status} {response.body!r}")
        return json.loads(response.body) if response.body else None

    def login(self, subject, return_to=None):
        login_query = "?" + urlencode({"returnTo": return_to}) if return_to is not None else ""
        login = self.request(APP + "/auth/login" + login_query)
        self.assert_cookie(login, "__Host-project_memory_login")
        authorization = login.redirect()
        require(origin(authorization) == ISSUER, "Login must use the configured issuer")
        query = parse_qs(urlsplit(authorization).query)
        require(query.get("response_type") == ["code"] and query.get("code_challenge_method") == ["S256"],
                "Login must use Authorization Code and PKCE S256")
        require(all(query.get(name) for name in ("state", "nonce", "code_challenge")), "Missing OIDC parameters")
        prompts = []
        response = self.request(authorization)
        for _ in range(12):
            if response.status in (302, 303):
                location = response.redirect()
                if origin(location) == APP:
                    callback = urlsplit(location)
                    require(callback.path == "/auth/callback" and parse_qs(callback.query).get("code"),
                            "Issuer did not return an authorization code to the registered callback")
                    require(prompts == ["login", "consent"], "Expected synthetic login and consent forms")
                    completed = self.request(location)
                    require(completed.redirect() == APP + (return_to or SESSION), "Unexpected callback destination")
                    self.assert_cookie(completed, "__Host-project_memory_session")
                    return self.api(SESSION)
                response = self.request(location)
                continue

            require(response.status == 200 and origin(response.url) == ISSUER,
                    f"Expected issuer interaction form, received {response.status}")
            action = re.search(rb'<form autocomplete="off" action="([^"]+)" method="post">', response.body)
            prompt = re.search(rb'name="prompt" value="(login|consent)"', response.body)
            require(action and prompt, "Expected the R0 oidc-provider development form")
            form = {"prompt": prompt[1].decode()}
            prompts.append(form["prompt"])
            if form["prompt"] == "login":
                form.update(login=subject, password="synthetic")
            target = urljoin(response.url, action[1].decode())
            require(origin(target) == ISSUER, "Issuer interaction must stay at the issuer")
            response = self.request(target, "POST", urlencode(form), "application/x-www-form-urlencoded", ISSUER)
        raise AssertionError("Too many OIDC redirects")

    @staticmethod
    def assert_cookie(response, name):
        cookies = response.headers.get_all("set-cookie", [])
        required = ("secure", "httponly", "samesite=lax")
        require(any(header.startswith(f"{name}=") and
                    set(required) <= {part.strip().lower() for part in header.split(";")[1:]}
                    for header in cookies), f"Expected Secure, HttpOnly, SameSite=Lax on {name}")


def register(browser, locator, user_id, status):
    return browser.api(CATALOG, status, "POST", {
        "provider": "github", "locator": f"synthetic/{locator}", "maintainerUserId": user_id,
    })


def catalog(browser, *expected, path=CATALOG):
    rows = browser.api(path)
    require(sorted(row["id"] for row in rows) == sorted(expected), f"Unexpected visible project IDs at {path}")
    return rows


def hidden(browser, *project_ids):
    unknown = browser.request(f"{APP}{CATALOG}/{MISSING}")
    require(unknown.status == 404, "Missing project must return 404")
    for project_id in project_ids:
        denied = browser.request(f"{APP}{CATALOG}/{project_id}")
        require((denied.status, denied.body) == (404, unknown.body), "Hidden and missing project responses differ")


def replace_maintainer(browser, project_id, previous_id, next_id, status=204):
    browser.api(f"{CATALOG}/{project_id}/maintainer", status, "PUT", {
        "expectedMaintainerUserId": previous_id, "maintainerUserId": next_id,
    })


def postgres_query(sql):
    return compose("exec", "-T", "postgres", "psql", "-U", "obsidian_r1", "-d", "obsidian_r1", "-Atc", sql)


def verify_shutdown(directory, admin, member, outsider, field, renamed):
    browsers = (admin, member, outsider)
    sessions = [browser.api(SESSION) for browser in browsers]
    roles_query = "SELECT project_id, user_id, role FROM project_memberships ORDER BY project_id, user_id;"
    roles = postgres_query(roles_query)
    public_ca = (directory / "ca.pem").read_bytes()
    restarted_ca = directory / "restarted-ca.pem"
    services = ("gateway", "server", "postgres", "oidc")

    for cycle in (1, 2):
        started = monotonic()
        compose("stop")
        elapsed = monotonic() - started
        rows = [json.loads(line) for line in compose("ps", "--all", "--format", "json").splitlines()]
        statuses = {row["Service"]: (row["State"], row["ExitCode"]) for row in rows if row["Service"] in services}
        require(statuses == dict.fromkeys(services, ("exited", 0)), f"Unexpected stop state: {statuses}")
        print(f"R1 stop {cycle}: {elapsed:.2f}s; " + " ".join(f"{service}=0" for service in services), flush=True)

        compose("up", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "45")
        compose("cp", "gateway:/r1-ca/ca.pem", str(restarted_ca))
        require(restarted_ca.read_bytes() == public_ca, "Local CA changed after restart")
        require([browser.api(SESSION) for browser in browsers] == sessions, "Session changed after restart")
        require(postgres_query(roles_query) == roles, "Project roles changed after restart")
        require(admin.api(f"{CATALOG}/{field['id']}") == field, "Field Notes changed after restart")
        require(member.api(f"{CATALOG}/{renamed['id']}") == renamed, "BookReader binding changed after restart")
        metadata = outsider.request(ISSUER + "/.well-known/openid-configuration")
        require(metadata.status == 200 and json.loads(metadata.body)["issuer"] == ISSUER, "Issuer changed after restart")
        print(f"R1_STOP_UP_OK cycle={cycle} sessions=3 roles=unchanged bindings=unchanged ca=unchanged", flush=True)


def verify_web(browser, book_id, field_id, private_id):
    root = browser.request(APP + "/")
    require(root.status == 200 and root.headers.get_content_type() == "text/html", "Expected the Vite shell")
    require(root.headers.get("cache-control") == "no-store", "Unexpected HTML cache policy")
    protected = os.environ.get("R2_CHECK_PROJECT_PAGE_ACCESS") == "true"
    for project_id in (book_id, field_id, private_id, MISSING):
        deep_link = browser.request(f"{APP}/projects/{project_id}")
        status = 404 if protected and project_id in (private_id, MISSING) else 200
        require(deep_link.status == status and deep_link.body == root.body,
                f"Direct project page must return the Vite shell with HTTP {status}")
    assets = re.findall(rb'(?:src|href)="(/assets/[^"]+)"', root.body)
    require(assets, "Expected built Vite asset references in the HTML")
    asset_types = {".js": "text/javascript", ".css": "text/css"}
    for asset in assets:
        url = APP + asset.decode()
        response = browser.request(url)
        content_type = response.headers.get_content_type()
        expected_type = asset_types.get(Path(urlsplit(url).path).suffix)
        require(response.status == 200 and response.body and content_type != "text/html" and
                (not expected_type or content_type == expected_type), f"Incorrect static asset response for {asset!r}")
        require(int(response.headers["content-length"]) == len(response.body), "Incorrect asset Content-Length")
        head = browser.request(url, "HEAD")
        require(head.status == 200 and head.headers["content-length"] == response.headers["content-length"] and
                head.headers.get_content_type() == content_type, "HEAD and GET asset headers differ")
    for path in ("/assets/missing.js", "/projects/not-a-uuid", f"/projects/{MISSING}/extra",
                 "/unknown", "/api/missing", "/auth/missing", "/health/missing"):
        response = browser.request(APP + path)
        require(response.status == 404 and response.headers.get_content_type() != "text/html",
                f"{path} must return 404 outside the UI fallback")
    require(browser.request(APP + "/", "POST").status == 405, "POST must not receive the Vite shell")
    print(f"R1_WEB_HTTP_OK assets={len(assets)} deep_links=4 protected={protected}", flush=True)


def seed_web(directory):
    compose("cp", "gateway:/r1-ca/ca.pem", str(directory / "ca.pem"))
    admin = Browser(directory, "admin")
    member = Browser(directory, "member")
    admin_user = admin.login("r1-admin", "/")["userId"]
    member_user = member.login("r1-member")["userId"]
    require(admin_user != member_user, "Expected two distinct synthetic OIDC identities")
    compose("exec", "-T", "server", "npm", "run", "bootstrap-admin", "--", ISSUER, "r1-admin")

    repositories = json.loads(compose("exec", "-T", "server", "cat", "/r1-registry/repositories.json"))
    locators = {row["repositoryId"]: row["locator"].removeprefix("synthetic/") for row in repositories}
    book = register(admin, locators["1001"], member_user, (200, 201))
    field = register(admin, locators["1002"], admin_user, (200, 201))
    private = register(admin, locators["1003"], admin_user, (200, 201))
    admin.api(f"{CATALOG}/{field['id']}/members/{member_user}", 204, "PUT", {"role": "reader"})
    catalog(member, book["id"], field["id"])
    catalog(admin, field["id"], private["id"])
    hidden(member, private["id"])
    hidden(admin, book["id"])
    verify_web(member, book["id"], field["id"], private["id"])
    deep_link = Browser(directory, "deep-link")
    require(deep_link.login("r1-member", f"/projects/{book['id']}")["userId"] == member_user,
            "Direct UI callback must preserve the identity")
    print(f"R1_WEB_FIXTURES_OK BookReader={book['id']} FieldNotes={field['id']} PrivateArchive={private['id']}",
          flush=True)


def run(directory, check_shutdown=False):
    compose("cp", "gateway:/r1-ca/ca.pem", str(directory / "ca.pem"))
    database = postgres_query("SHOW server_version_num; SELECT name FROM schema_migrations ORDER BY version;")
    version, *migrations = database.splitlines()
    require(190000 <= int(version) < 200000, "Expected PostgreSQL 19")
    require(set(migrations) >= {"001-identity.sql", "002-projects.sql"}, "Expected R1 migrations")
    print(f"R1 PostgreSQL {version}: {', '.join(migrations)}", flush=True)

    anonymous, admin, member, outsider = [Browser(directory, name) for name in ("anonymous", "a", "b", "c")]
    anonymous.api("/health/ready")
    metadata = anonymous.request(ISSUER + "/.well-known/openid-configuration")
    require(metadata.status == 200 and json.loads(metadata.body)["issuer"] == ISSUER, "Unexpected OIDC discovery")
    anonymous.api(SESSION, 401)
    anonymous.api(CATALOG, 401)
    user_b = member.login("r1-member")
    user_a = admin.login("r1-admin")
    user_c = outsider.login("r1-outsider")
    a, b, c = [user["userId"] for user in (user_a, user_b, user_c)]
    require(len({a, b, c}) == 3, "OIDC subjects must resolve to distinct users")
    require(all(user["platformAdmin"] is False for user in (user_a, user_b, user_c)),
            "Use a fresh R1 project and database for this first-bootstrap scenario")
    catalog(member)
    register(member, "bookreader", b, 403)
    bootstrap = ("exec", "-T", "server", "npm", "run", "bootstrap-admin", "--", ISSUER)
    compose(*bootstrap, "r1-admin")
    compose(*bootstrap, "r1-admin")
    compose(*bootstrap, "r1-member", expected=1)
    require(admin.api(SESSION) == {"userId": a, "platformAdmin": True}, "Off-HTTP bootstrap must grant only A")
    require(member.api(SESSION) == user_b, "Bootstrap must preserve B's lack of admin rights")
    print("R1 HTTPS OIDC: 3 distinct sessions, first-admin bootstrap repeated, reassignment refused", flush=True)

    register(admin, "unknown", a, 422)
    register(admin, "bookreader", MISSING, 422)
    book = register(admin, "bookreader", b, 201)
    field = register(admin, "field-notes", a, 201)
    book_id, field_id = book["id"], field["id"]
    require(book["name"] == "BookReader" and field["name"] == "Field Notes", "Unexpected project names")
    require(book["description"] and field["description"], "Demo project descriptions are required")
    require(book["repository"]["repositoryId"] == "1001" and field["repository"]["repositoryId"] == "1002",
            "Project bindings must use trusted repository IDs")
    catalog(admin, field_id)
    catalog(member, book_id)
    catalog(outsider)
    catalog(member, book_id, path=f"{CATALOG}?q=book")
    catalog(admin, path=f"{CATALOG}?q=book")
    require(member.api(f"{CATALOG}/{book_id}") == book, "Member project detail differs from registration")
    require(admin.api(f"{CATALOG}/{field_id}") == field, "Admin's member project detail differs from registration")
    hidden(admin, book_id)
    hidden(member, field_id)
    hidden(outsider, book_id, field_id)
    print(f"R1 projects: BookReader={book_id} Field Notes={field_id}; hidden and missing HTTP 404 bodies match",
          flush=True)

    compose("run", "--rm", "--no-deps", "registry", "renamed")
    register(admin, "bookreader", a, 422)
    renamed = register(admin, "bookreader-renamed", a, 200)
    repository = renamed["repository"]
    require(renamed["id"] == book_id and repository["repositoryId"] == "1001", "Rename changed binding identity")
    require(repository["url"].endswith("/bookreader-renamed") and repository["name"] == "BookReader Renamed",
            "Rename must refresh displayed repository metadata")
    require(member.api(f"{CATALOG}/{book_id}") == renamed, "Rename must preserve member access")
    hidden(admin, book_id)
    require(register(admin, "bookreader-renamed", c, 200) == renamed, "Identical registration must be stable")
    print(f"R1 rename: repository 1001 kept ProjectId {book_id}, updated metadata and preserved membership", flush=True)

    grant = f"{CATALOG}/{field_id}/members/{b}"
    admin.api(grant, 204, "PUT", {"role": "reader"})
    catalog(member, book_id, field_id)
    member.api(grant, 403, "PUT", {"role": "commenter"})
    admin.api(grant, 204, "DELETE")
    replace_maintainer(admin, book_id, c, a, 409)
    replace_maintainer(admin, book_id, b, a)
    catalog(member)
    hidden(member, book_id, field_id)
    catalog(admin, book_id, field_id)
    replace_maintainer(admin, book_id, a, b)
    catalog(member, book_id)
    catalog(admin, field_id)
    if check_shutdown:
        verify_shutdown(directory, admin, member, outsider, field, renamed)
    logout = member.request(APP + "/auth/logout", "POST", request_origin=APP)
    require(logout.status in (200, 204, 302, 303), f"Unexpected logout status {logout.status}")
    member.api(SESSION, 401)
    print("R1 membership: grant, forbidden self-promotion, revoke, stale/replaced maintainer and logout verified",
          flush=True)
    print(f"R1_LOCAL_OK project={PROJECT} api={APP} issuer={ISSUER}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--web", action="store_true", help="Use the Compose overlay for the R1.2 candidate")
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument("--check-shutdown", action="store_true", help="Test two full stop/up cycles before logout")
    actions.add_argument("--seed-web", action="store_true", help="Set up the two browser fixtures and verify UI routes")
    options = parser.parse_args()
    if options.web or options.seed_web:
        if not all(os.environ.get(key) for key in ("R1_PROJECT", "R1_API_PORT", "R1_OIDC_PORT")):
            parser.error("Set the isolated Compose project and both fixture ports explicitly")
        COMPOSE_FILES.extend(("-f", str(Path(__file__).with_name("compose.web.yaml"))))
    with TemporaryDirectory(prefix="obsidian-r1-check-") as temporary:
        if options.seed_web:
            seed_web(Path(temporary))
        else:
            run(Path(temporary), check_shutdown=options.check_shutdown)
