"""Scoped Knowledge Compiler read replica. Bind locally behind a TLS proxy."""

import argparse
from base64 import urlsafe_b64decode, urlsafe_b64encode
from contextlib import asynccontextmanager
from hashlib import sha256
import hmac
import json
import logging
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
import time

from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from mcp.server.transport_security import RequestBodyLimitMiddleware
from pydantic import ValidationError
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route
import uvicorn

from scripts.mcp_stdio import LocalStdioMcpServer
from replica_store import Batch, Replica


def verify_grant(token: str, secret: bytes) -> dict | None:
    """Verify the exact bytes signed by the coordinator before decoding claims."""
    try:
        payload, signature = token.encode("ascii").split(b".")
        expected = urlsafe_b64encode(hmac.digest(secret, payload, "sha256")).rstrip(b"=")
        if not hmac.compare_digest(signature, expected):
            return None
        grant = json.loads(urlsafe_b64decode(payload + b"=" * (-len(payload) % 4)))
        if not isinstance(grant, dict):
            return None
        if any(not isinstance(grant.get(k), str) or not grant[k].strip()
               or not grant[k].isprintable() for k in ("scope", "sub")):
            return None
        if not re.fullmatch(r"(?:project|knowledge|experience):[^\W_][\w.-]{0,79}", grant["scope"]):
            return None
        if type(grant.get("grantVersion")) is not int:
            return None
        now = int(time.time())
        if type(grant.get("exp")) is not int or not now < grant["exp"] <= now + 900:
            return None
        return grant
    except (ValueError, UnicodeError, RecursionError):
        return None


def note_path(entry: dict) -> str:
    return "wiki/memory/" + sha256(entry["id"].encode()).hexdigest() + ".md"


def kc_call(snapshot: dict, name: str, args: dict) -> dict:
    """Create a private OKF projection of one revision for the upstream KC tools."""
    # KC computes BM25 and graph indexes on demand. Excluded records never
    # enter its document corpus, including during cache refresh and expiry.
    entries = snapshot["entries"]
    summary = {"scope": snapshot["scope"], "seq": snapshot["seq"]}
    if name == "kc_list_notes":
        return {**snapshot, "notes": [{"path": note_path(e)} for e in entries],
                "total_notes": len(entries)}
    if name == "kc_read_note" and not any(args.get("path") == note_path(e) for e in entries):
        return {**summary, "error": "not_found"}
    with TemporaryDirectory(prefix="kc-read-") as directory:
        root = Path(directory)
        (root / "wiki" / "memory").mkdir(parents=True)
        catalog = ['---', 'okf_version: "0.3"', 'title: Memory', '---', '# Memory']
        for entry in entries:
            rel = note_path(entry)
            fields = {
                "title": entry["l0"] or entry["id"], "type": "concept",
                "description": entry["l1"], "tags": entry["tags"],
                "aliases": [], "created": entry["createdAt"][:10], "updated": entry["updatedAt"][:10],
                "status": "stable", "generated": {"by": "paseo-bots", "at": entry["updatedAt"]},
                "x-paseo-id": entry["id"], "x-paseo-revision": entry["revision"],
                "x-paseo-uri": entry["uri"],
            }
            head = "\n".join(f"{k}: {json.dumps(v, ensure_ascii=False)}" for k, v in fields.items())
            (root / rel).write_text("---\n" + head + "\n---\n\n" + entry["l2"] + "\n", encoding="utf-8")
            catalog.append(f"- [Note]({rel})")
        (root / "index.md").write_text("\n".join(catalog) + "\n", encoding="utf-8")
        (root / "log.md").write_text("## " + time.strftime("%Y-%m-%d") + "\n\n- Published revision "
                                     + str(snapshot["seq"]) + ".\n", encoding="utf-8")
        result = LocalStdioMcpServer(root).handle_message({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": name, "arguments": args},
        })
        if not result or "error" in result:
            return {**summary, "error": "invalid_request"}
        return {**summary, **result["result"]["structuredContent"]}


def create_app(data: Path, sync_secret: bytes, grant_secret: bytes) -> Starlette:
    store = Replica(data)
    server = Server("paseo-kc-replica", version="1")
    transport = StreamableHTTPSessionManager(app=server, stateless=True, json_response=True)
    definitions = LocalStdioMcpServer(data).list_tools()
    for tool in definitions:
        tool["inputSchema"]["properties"]["minSeq"] = {"type": "integer", "minimum": 0}
    tools = [types.Tool(**item) for item in definitions]

    @server.list_tools()
    async def list_tools() -> list[types.Tool]:
        return tools

    @server.call_tool()
    async def read(name: str, arguments: dict) -> dict:
        if not any(t.name == name for t in tools):
            return {"error": "unknown_tool"}
        grant = server.request_context.request.scope["kc_grant"]
        if time.time() >= grant["exp"]:
            return {"error": "denied"}
        view = await run_in_threadpool(store.snapshot, grant["scope"], grant["grantVersion"])
        if "error" in view:
            return view
        if view["seq"] < arguments.get("minSeq", 0):
            return {"error": "stale", "seq": view["seq"]}
        try:
            result = await run_in_threadpool(kc_call, view, name, arguments)
        except Exception:
            # File paths, note text and stack traces are private to the replica.
            return {"error": "read_failed"}
        current = await run_in_threadpool(store.grant_version, grant["scope"])
        if current != grant["grantVersion"] or time.time() >= grant["exp"]:
            return {"error": "denied"}
        return result

    @asynccontextmanager
    async def lifespan(_):
        async with transport.run():
            yield

    class WorkerEndpoint:
        async def __call__(self, scope, receive, send):
            request = Request(scope)
            prefix, _, token = request.headers.get("authorization", "").partition(" ")
            grant = verify_grant(token, grant_secret) if prefix.lower() == "bearer" else None
            if not grant:
                await JSONResponse({"error": "unauthorized"}, 401)(scope, receive, send)
                return
            version = await run_in_threadpool(store.grant_version, grant["scope"])
            if version != grant["grantVersion"]:
                await JSONResponse({"error": "denied"}, 403)(scope, receive, send)
                return
            scope["kc_grant"] = grant
            await transport.handle_request(scope, receive, send)

    async def sync(request: Request):
        auth = request.headers.get("authorization", "").encode()
        if not hmac.compare_digest(auth, b"Bearer " + sync_secret):
            return JSONResponse({"error": "unauthorized"}, 401)
        if request.method == "GET":
            scope = request.query_params.get("scope", "")
            if not scope.strip() or len(scope) > 256 or not scope.isprintable():
                return JSONResponse({"error": "invalid_scope"}, 400)
            state = await run_in_threadpool(store.snapshot, scope)
            if request.query_params.get("export") != "1":
                del state["entries"]
                del state["tombstones"]
            return JSONResponse(state)
        try:
            batch = Batch.model_validate_json(await request.body())
            status, result = await run_in_threadpool(store.publish, batch)
            return JSONResponse(result, status)
        except (ValidationError, ValueError, OverflowError):
            return JSONResponse({"error": "invalid_batch"}, 400)

    async def health(_: Request):
        return JSONResponse({"ready": True})

    app = Starlette(routes=[
        Route("/healthz", health, methods=["GET"]),
        Route("/sync", sync, methods=["GET", "POST"]),
        Route("/mcp", WorkerEndpoint(), methods=["POST"]),
    ], lifespan=lifespan)
    app.add_middleware(RequestBodyLimitMiddleware, max_body_size=64 * 1024 * 1024)
    return app


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--port", type=int, required=True)
    options = parser.parse_args()
    sync = os.environ.pop("KC_SYNC_SECRET", "").encode()
    grant = os.environ.pop("KC_GRANT_SECRET", "").encode()
    if min(len(sync), len(grant)) < 32 or hmac.compare_digest(sync, grant):
        parser.error("Set separate KC_SYNC_SECRET and KC_GRANT_SECRET of at least 32 bytes each")
    os.umask(0o077)
    logging.basicConfig(level=logging.WARNING, force=True)
    app = create_app(options.data, sync, grant)
    uvicorn.run(app, host="127.0.0.1", port=options.port, proxy_headers=False,
                access_log=False, log_level="warning")
