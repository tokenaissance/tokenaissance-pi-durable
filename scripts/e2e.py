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
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

BASE = sys.argv[1] if len(sys.argv) > 1 else "https://tokenaissance-pi-durable.sakurainlab.workers.dev"
STAMP = uuid.uuid4().hex[:8]
EMAIL = f"e2e-{STAMP}@example.com"
PASSWORD = f"e2e-password-{STAMP}"
# The Computer step needs an account that is already on
# `agent_computer_allowlist`; the throwaway account above never is. Same
# contract as `SMOKE_EMAIL` / `SMOKE_PASSWORD` in scripts/smoke-exec.mjs.
E2E_EMAIL = os.environ.get("E2E_EMAIL", "").strip()
E2E_PASSWORD = os.environ.get("E2E_PASSWORD", "")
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


def fetch_raw(path, timeout=90):
    """GET a response as bytes plus headers, for the file routes.

    `call` decodes JSON and drops the headers; a preview and a download are
    judged on content-type, content-disposition and the byte count.
    """
    req = urllib.request.Request(f"{BASE}{path}", method="GET")
    req.add_header(
        "user-agent",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/126.0 Safari/537.36",
    )
    if COOKIE:
        req.add_header("cookie", "; ".join(f"{k}={v}" for k, v in COOKIE.items()))
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            # `HTTPMessage` keys keep the server's casing; lower-case them so the
            # assertions can say `content-type` and not guess.
            return res.status, {k.lower(): v for k, v in res.headers.items()}, res.read()
    except urllib.error.HTTPError as error:
        return error.code, {k.lower(): v for k, v in error.headers.items()}, error.read()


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


def wait_for_tool_call(session_id, names, timeout=180):
    """Wait until an assistant entry's `toolCalls` contains one of `names`.

    `ls` and `delete` exist only when the workspace extension is installed, so
    the name is the assertion: a flagged account that gets either one proves the
    Computer gate reached the run, not just that a tool ran.
    """
    deadline = time.time() + timeout
    seen = []
    while time.time() < deadline:
        for entry in fetch_entries(session_id):
            if entry.get("kind") != "assistant":
                continue
            for call_entry in entry.get("toolCalls") or []:
                name = call_entry.get("name")
                if not name:
                    continue
                if name not in seen:
                    seen.append(name)
                if name in names:
                    return call_entry, seen
        time.sleep(2)
    return None, seen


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

# 6. answer arrives
entries, assistant, _ = wait_for_answer(session_id)
text = (assistant or {}).get("text") or (assistant or {}).get("error")
step("answer", bool(assistant) and "e2e-ok" in (text or "").lower(), repr((text or "")[:60]))

# 7. tool call reaches the container
time.sleep(3)
known = len([e for e in fetch_entries(session_id) if e.get("kind") == "assistant"])
status, body = call("POST", f"/api/agent/sessions/{session_id}/messages",
                    {"text": "Run exactly this one bash command, then reply done:\n"
                             "printf '\\211PNG\\r\\n\\032\\n' > e2e.png && printf 'hello' > e2e.txt",
                     "operationId": f"e2e-c-{STAMP}"})
entries, assistant, tools = wait_for_answer(session_id, timeout=180, known_assistants=known)
step("tool runs in the sandbox", bool(tools),
     f"tool-results={len(tools)} first={(tools[0]['result'][:48] if tools else None)!r}")

# 7b. the file routes carry the same bytes the container holds
status, headers, body = fetch_raw(
    f"/api/agent/sessions/{session_id}/files?path=e2e.png")
step("preview returns the image bytes",
     status == 200 and headers.get("content-type") == "image/png" and len(body) == 8,
     f"{status} type={headers.get('content-type')} bytes={len(body)}")

status, headers, body = fetch_raw(
    f"/api/agent/sessions/{session_id}/files?path=e2e.png&download=1")
step("download is an attachment of the same bytes",
     status == 200
     and str(headers.get("content-disposition", "")).startswith("attachment;")
     and headers.get("content-type") == "application/octet-stream"
     and len(body) == 8,
     f"{status} disposition={headers.get('content-disposition')!r} bytes={len(body)}")

status, headers, body = fetch_raw(
    f"/api/agent/sessions/{session_id}/files?path=e2e.txt&download=1")
step("a text file downloads byte for byte",
     status == 200 and body == b"hello",
     f"{status} bytes={len(body)} body={body!r}")

# 7c. quota refuses a burst — measured warm, because a cold submit takes seconds
# (the object restores the workspace before it accepts the prompt), and a bucket
# that compares "now" with the *claim* time would look broken if the first call
# held the request open for longer than the interval.
status, body = call("POST", f"/api/agent/sessions/{session_id}/messages",
                    {"text": "Reply e2e-ok", "operationId": f"e2e-b-{STAMP}"})
step("a warm submit is accepted", status == 202, f"{status}")
status, body = call("POST", f"/api/agent/sessions/{session_id}/messages",
                    {"text": "again", "operationId": f"e2e-c2-{STAMP}"})
step("quota refuses the next one", status == 429,
     f"{status} {json.dumps(body)[:70]}")

# the bucket is a minimum interval, not a ban: waiting it out is accepted
time.sleep(3)
status, body = call("POST", f"/api/agent/sessions/{session_id}/messages",
                    {"text": "Reply e2e-ok", "operationId": f"e2e-c3-{STAMP}"})
step("the quota recovers after the interval", status == 202, f"{status}")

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

# 11. the Computer workspace: a file tool that does not exist without it.
# The throwaway account this script creates can never be on the allowlist, so
# the default run skips this step and stays green with the flag off. With
# E2E_EMAIL/E2E_PASSWORD (a pre-allowlisted account, like SMOKE_* in
# scripts/smoke-exec.mjs) it signs in there and asks for `ls`, which is added
# only by the workspace extension.
if not E2E_EMAIL or not E2E_PASSWORD:
    print("SKIP (computer flag off)  |  set E2E_EMAIL/E2E_PASSWORD to a pre-allowlisted account")
else:
    COOKIE.clear()
    status, body = call("POST", "/api/auth/sign-in/email",
                        {"email": E2E_EMAIL, "password": E2E_PASSWORD})
    signed_in = status == 200 and isinstance(body, dict) and "user" in body
    computer_session = None
    if signed_in:
        status, body = call("POST", "/api/agent/sessions", {})
        computer_session = (body.get("data", {}) or {}).get("id") if isinstance(body, dict) else None
    selected = None
    tool_names = []
    if computer_session:
        # The account may have just been used by a smoke run; the submit bucket
        # is a 2 s minimum interval.
        time.sleep(3)
        status, body = call(
            "POST", f"/api/agent/sessions/{computer_session}/messages",
            {"text": "Call the file tool named `ls` on /workspace now (not bash), "
                     "then reply done.",
             "operationId": f"e2e-computer-{STAMP}"})
        selected, tool_names = wait_for_tool_call(computer_session, {"ls", "delete"})
    step("computer-only tool appears in toolCalls",
         signed_in and bool(computer_session) and selected is not None,
         f"sign-in={signed_in} toolCalls={tool_names or 'none'} "
         f"selected={(selected or {}).get('name')}")
    # Leave the pre-allowlisted account the way the earlier steps leave the
    # throwaway one: one archived conversation, no live run.
    if computer_session:
        call("DELETE", f"/api/agent/sessions/{computer_session}")

print()
passed = sum(1 for _, ok, _ in results if ok)
print(f"{passed}/{len(results)} passed")
print(f"account: {EMAIL}")
sys.exit(0 if passed == len(results) else 1)
