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



def call_raw(method, path, body):
    """Send raw bytes (file uploads are not JSON)."""
    url = f"{BASE}{path}"
    req = urllib.request.Request(url, data=body, method=method)
    req.add_header("content-type", "application/octet-stream")
    req.add_header(
        "user-agent",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/126.0 Safari/537.36",
    )
    if COOKIE:
        req.add_header("cookie", "; ".join(f"{k}={v}" for k, v in COOKIE.items()))
    try:
        with urllib.request.urlopen(req, timeout=90) as res:
            return res.status, res.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()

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

# 7c. the submit bucket: a burst must lose at least one, and it is an interval
# not a ban. The bucket lives in the Durable Object (`claimQuota`), so this is
# also a check that the claim is durable rather than per-isolate.
started = time.time()
burst = []
for n in range(3):
    status, body = call("POST", f"/api/agent/sessions/{session_id}/messages",
                        {"text": "burst", "operationId": f"e2e-q-{STAMP}-{n}"})
    burst.append(status)
    if status == 429:
        break
elapsed_ms = int((time.time() - started) * 1000)
if 429 in burst:
    step("a submit burst is throttled", True, f"{burst} in {elapsed_ms}ms")
elif elapsed_ms > 2000 * len(burst):
    print(f"SKIP  a submit burst is throttled  |  {burst} in {elapsed_ms}ms, slower than the 2s window")
else:
    step("a submit burst is throttled", False, f"{burst} in {elapsed_ms}ms (no 429)")

# The bucket is a minimum interval, not a ban: waiting it out passes the gate.
# 202 (accepted) and 402 (out of credits) both prove the bucket released; only
# a repeat 429 means it did not.
time.sleep(3)
status, body = call("POST", f"/api/agent/sessions/{session_id}/messages",
                    {"text": "Reply e2e-ok", "operationId": f"e2e-c3-{STAMP}"})
step("the submit bucket recovers after the interval", status != 429, f"{status}")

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


# 9b. a foreign or missing conversation is a 404, not an empty transcript
status, body = call("GET", "/api/agent/sessions/999999999/messages")
step("missing conversation is 404",
     status == 404 and isinstance(body, dict) and body.get("code") == -1,
     f"{status} {json.dumps(body)[:80]}")
status, body = call("GET", "/api/agent/sessions/999999999/events")
step("missing conversation has no stream", status == 404,
     f"{status} {json.dumps(body)[:80]}")

# 9c. unauthenticated reads are refused in the envelope, not served
saved = dict(COOKIE)
COOKIE.clear()
status, body = call("GET", "/api/agent/sessions")
COOKIE.update(saved)
unauth_ok = status == 200 and isinstance(body, dict) and body.get("code") == -1
step("unauthenticated list is refused", unauth_ok,
     f"{status} code={body.get('code') if isinstance(body, dict) else '?'}")

# 9d. /files: PUT is the only write verb; DELETE must not exist
status, raw = call_raw("PUT", f"/api/agent/sessions/{session_id}/files?path=put.txt",
                       b"put-ok")
step("upload writes the bytes", status == 200 and b"put.txt" in raw,
     f"{status} {raw[:80]!r}")
status, headers, body = fetch_raw(
    f"/api/agent/sessions/{session_id}/files?path=put.txt&download=1")
step("uploaded bytes come back", status == 200 and body == b"put-ok",
     f"{status} bytes={len(body)} body={body!r}")
status, raw = call_raw("DELETE", f"/api/agent/sessions/{session_id}/files?path=put.txt", b"")
step("/files has no DELETE", status == 405,
     f"{status} {raw[:60]!r}")

# 9f. an unauthenticated submit is refused before any charge
saved = dict(COOKIE)
COOKIE.clear()
status, body = call("POST", f"/api/agent/sessions/{session_id}/messages",
                    {"text": "x", "operationId": f"e2e-u-{STAMP}"})
COOKIE.update(saved)
back = {"status": status, "body": body}
step("unauthenticated submit is refused",
     (status == 200 and isinstance(body, dict) and body.get("code") == -1) or status == 401,
     json.dumps(back)[:90])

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
