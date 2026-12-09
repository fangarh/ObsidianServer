import json
import os
import sys
from pathlib import Path
from urllib.parse import urlparse


home = Path("/opt/data")
url, model, context = sys.argv[1:]
parsed = urlparse(url)
if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
    raise SystemExit("Expected the dedicated Qwen base URL")
if parsed.path != "/v1" or parsed.query or parsed.fragment or int(context) < 64000:
    raise SystemExit("Expected /v1 and a runtime context of at least 64,000 tokens")
key = sys.stdin.read().strip()
if key and any(not c.isalnum() and c not in "_-." for c in key):
    raise SystemExit("Unexpected Qwen bearer key format")
os.umask(0o077)
home.chmod(0o700)
config = {
    "model": {"provider": "custom", "base_url": url, "default": model,
              "context_length": int(context), "key_env": "R5_QWEN_API_KEY"},
    "platform_toolsets": {"api_server": []},
    "memory": {"memory_enabled": False, "user_profile_enabled": False},
    "auxiliary": {"title_generation": {"enabled": False}},
}
for name, data in {"config.yaml": json.dumps(config, indent=2), ".env": f"R5_QWEN_API_KEY={key}\n"}.items():
    temporary = home / f"{name}.next"
    temporary.write_text(data + "\n", encoding="utf-8")
    temporary.chmod(0o600)
    os.chown(temporary, 10000, 10000)
    temporary.replace(home / name)
os.chown(home, 10000, 10000)
