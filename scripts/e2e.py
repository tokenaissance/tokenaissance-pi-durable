"""End-to-end run against a deployed instance.

    python3 scripts/e2e.py https://<worker>.workers.dev

Creates an account on the TARGET (named e2e-<random>@example.com), walks the user
path and the guards around it, and prints the email it created. Deleting that
account afterwards does not remove its Durable Object's data — see
docs/DATA_RETENTION.md.

Covers the path a user takes (sign-up -> session -> prompt -> answer -> tool ->
abort -> archive) plus the guards around it (quota, health, usage).

Every step prints PASS/FAIL with the evidence it judged on, so a failure names the
step instead of the script.
"""
import json
import sys
import time
import urllib.error
import urllib.request
import uuid

BASE = sys.argv[1] if len(sys.argv) > 1 else "https://tokenaissance-pi-durable.sakurainlab.workers.dev"
STAMP = uuid.uuid4().hex[:8]
EMAIL = f"e2e-{STAMP}@example.com"
PASSWORD = f"e2e-password-{STAMP}"
COOKIE = {}
results = []


def call(method, path, body=None, timeout=90):
    url = f"{BASE}{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("content-type", "application/json")
    # Cloudflare's bot fight answers the default urllib agent with 1010.
    req.add_header(
        "user-agent",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/126.0 Safari/537.36",
    )
    if COOKIE:
        req.add_header("cookie", "; ".join(f"{k}={v}" for k, v in COOKIE.items()))
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            raw = res.read().decode()
            for header in res.headers.get_all("set-cookie") or []:
                name, _, rest = header.partition("=")
                COOKIE[name.strip()] = rest.split(";")[0]
            try:
                return res.status, json.loads(raw)
            except json.JSONDecodeError:
                return res.status, raw
    except urllib.error.HTTPError as error:
        raw = error.read().decode()
        try:
            return error.code, json.loads(raw)
        except json.JSONDecodeError:
            return error.code, raw


def step(name, ok, evidence):
    results.append((name, ok, evidence))
    print(f"{'PASS' if ok else 'FAIL'}  {name}  |  {evidence}")


def fetch_entries(session_id):
    status, body = call("GET", f"/api/agent/sessions/{session_id}/messages")
    return body.get("data", []) if isinstance(body, dict) else []


def wait_for_answer(session_id, timeout=150, known_assistants=0):
    """Wait until an assistant entry beyond `known_assistants` exists.

    Counting rather than "any assistant" matters: a second prompt in the same
    conversation would otherwise be judged on the previous answer.
    """
    deadline = time.time() + timeout
    while time.time() < deadline:
        data = fetch_entries(session_id)
        assistants = [
            e for e in data
            if e.get("kind") == "assistant" and (e.get("text") or e.get("error"))
        ]
        tools = [e for e in data if e.get("kind") == "tool-result"]
        if len(assistants) > known_assistants:
            return data, assistants[-1], tools
        time.sleep(2)
    return fetch_entries(session_id), None, []


# 1. health
status, body = call("GET", "/api/health")
step("health", status == 200 and body.get("ok") is True,
     f"{status} bindings={body.get('bindings') if isinstance(body, dict) else body}")

# 2. sign-up
status, body = call("POST", "/api/auth/sign-up/email",
                    {"name": "E2E", "email": EMAIL, "password": PASSWORD})
step("sign-up", status == 200 and isinstance(body, dict) and "user" in body, f"{status} {EMAIL}")

# 3. create session
status, body = call("POST", "/api/agent/sessions", {})
session_id = body.get("data", {}).get("id") if isinstance(body, dict) else None
step("create session", status == 200 and bool(session_id), f"{status} id={session_id}")

# 4. submit -> 202
status, body = call("POST", f"/api/agent/sessions/{session_id}/messages",
                    {"text": "Reply with exactly: e2e-ok", "operationId": f"e2e-a-{STAMP}"})
step("submit accepted", status == 202 and body.get("data", {}).get("accepted") is True,
     f"{status} {json.dumps((body or {}).get('data') if isinstance(body, dict) else body)[:80]}")

# 5. quota: a second submit within the window is refused by the object
status, body = call("POST", f"/api/agent/sessions/{session_id}/messages",
                    {"text": "again", "operationId": f"e2e-b-{STAMP}"})
step("quota refuses a burst", status == 429, f"{status} {json.dumps(body)[:70]}")

# 6. answer arrives
entries, assistant, _ = wait_for_answer(session_id)
text = (assistant or {}).get("text") or (assistant or {}).get("error")
step("answer", bool(assistant) and "e2e-ok" in (text or "").lower(), repr((text or "")[:60]))

# 7. tool call reaches the container
time.sleep(3)
known = len([e for e in fetch_entries(session_id) if e.get("kind") == "assistant"])
status, body = call("POST", f"/api/agent/sessions/{session_id}/messages",
                    {"text": "Use the write tool to create e2e.txt containing hello. Then reply done.",
                     "operationId": f"e2e-c-{STAMP}"})
entries, assistant, tools = wait_for_answer(session_id, timeout=180, known_assistants=known)
step("tool runs in the sandbox", bool(tools),
     f"tool-results={len(tools)} first={(tools[0]['result'][:48] if tools else None)!r}")

# 8. abort stops a run
time.sleep(3)
status, body = call("POST", f"/api/agent/sessions/{session_id}/messages",
                    {"text": "Count from 1 to 200, one number per line.",
                     "operationId": f"e2e-d-{STAMP}"})
time.sleep(5)
status, body = call("POST", f"/api/agent/sessions/{session_id}/abort", {})
aborted = isinstance(body, dict) and body.get("data", {}).get("aborted") is True
first = fetch_entries(session_id)
time.sleep(6)
second = fetch_entries(session_id)
step("abort stops the run", aborted and len(first) == len(second),
     f"aborted={aborted} entries {len(first)}->{len(second)}")

# 9. usage is accounted
status, body = call("GET", "/api/agent/sessions")
rows = body.get("data", []) if isinstance(body, dict) else []
mine = next((r for r in rows if r["id"] == session_id), None)
usage = (mine or {}).get("usage") or {}
step("usage accounted", bool(usage.get("totalTokens")),
     f"tokens={usage.get('totalTokens')} cost={usage.get('costUsd')}")

# 10. archive removes it from the list
status, body = call("DELETE", f"/api/agent/sessions/{session_id}")
status2, body2 = call("GET", "/api/agent/sessions")
still = any(r["id"] == session_id for r in body2.get("data", []))
step("archive removes it", status == 200 and not still, f"{status} still_listed={still}")

print()
passed = sum(1 for _, ok, _ in results if ok)
print(f"{passed}/{len(results)} passed")
print(f"account: {EMAIL}")
sys.exit(0 if passed == len(results) else 1)
