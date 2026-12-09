import json
import os
import socket
import sys
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4


opener = build_opener(ProxyHandler({}))
gateway = "http://127.0.0.1:8642"


def request(url, key=None, payload=None, timeout=10):
    headers = {"Accept": "application/json"}
    if key:
        headers["Authorization"] = f"Bearer {key}"
    data = None
    if payload is not None:
        data = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
    with opener.open(Request(url, data=data, headers=headers), timeout=timeout) as response:
        return json.load(response)


assert request(f"{gateway}/health")["status"] == "ok"
try:
    request(f"{gateway}/v1/models")
except HTTPError as error:
    assert error.code == 401
else:
    raise SystemExit("Hermes accepted an unauthenticated API request")
key = os.environ["API_SERVER_KEY"]
gateway_models = request(f"{gateway}/v1/models", key)["data"]
assert gateway_models
try:
    socket.create_connection(("1.1.1.1", 443), timeout=3).close()
except OSError:
    pass
else:
    raise SystemExit("Public TCP is reachable from Hermes")
print("Hermes: health, bearer authentication and blocked public TCP OK", flush=True)

if "--model" in sys.argv:
    from dotenv import dotenv_values
    from hermes_cli.config import load_config_readonly

    home = Path(os.environ.get("HERMES_HOME", "/opt/data"))
    model = load_config_readonly()["model"]
    model_id = model["default"]
    url = model["base_url"].rstrip("/")
    key_name = model.get("key_env", "R5_QWEN_API_KEY")
    upstream_key = os.environ.get(key_name) or dotenv_values(home / ".env").get(key_name)
    models = request(f"{url}/models", upstream_key)["data"]
    assert any(item["id"] == model_id for item in models), f"Model absent: {model_id}"
    print(f"Qwen: internal route and configured model {model_id} OK", flush=True)
    if int(model["context_length"]) < 64_000:
        raise SystemExit("The configured runtime context is below Hermes v1.0.0's 64,000-token minimum")
    prompt = [
        {"role": "system", "content": f"R5 synthetic smoke run {uuid4().hex}."},
        {"role": "user", "content": "Reply with only R5_OK. No tools are needed."},
    ]
    reply = request(f"{gateway}/v1/chat/completions", key, {
        "model": gateway_models[0]["id"],
        "messages": prompt,
        "model_options": {"reasoning_effort": "none"},
        "stream": False,
    }, timeout=420)
    text = reply["choices"][0]["message"]["content"]
    assert text.strip() == "R5_OK", "Hermes returned an unexpected completion"
    print("Hermes → Qwen: completion OK")
