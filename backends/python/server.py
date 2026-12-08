#!/usr/bin/env python3
import json
import os
import re
import time
import uuid
import asyncio
from pathlib import Path

from aiohttp import web

PORT = int(os.environ.get("PORT", "8080"))
ROOT = Path(__file__).resolve().parent.parent.parent / 'frontend'
FILES_DIR = Path(os.environ.get("FILES_DIR") or (Path(__file__).resolve().parent.parent.parent / 'data' / 'files'))
MAX_FILE_SIZE = int(os.environ.get("MAX_FILE_SIZE", str(20 * 1024 * 1024)))
MAX_TOTAL_SIZE = int(os.environ.get("MAX_TOTAL_SIZE", str(1024 * 1024 * 1024)))
FILE_ID_RE = re.compile(r"^[a-z0-9]{1,64}$")

clients: dict[web.WebSocketResponse, dict] = {}
user_sessions: dict[str, dict] = {}
group_files: dict[str, dict] = {}
total_size = 0
upload_lock: "asyncio.Lock | None" = None


def sanitize_file_name(name: str) -> str:
    n = (name or "").replace("\\", "/")
    n = n.rsplit("/", 1)[-1]
    n = "".join(ch for ch in n if ord(ch) >= 0x20 and ord(ch) != 0x7F).strip()
    if len(n) > 200:
        n = n[:200]
    if not n or n in (".", ".."):
        return "file"
    return n


def limit_text(value: str, max_len: int) -> str:
    return (value or "").strip()[:max_len]


def format_size(size: int) -> str:
    if size >= 1024 * 1024:
        return f"{size / 1024 / 1024:.1f}MB"
    if size >= 1024:
        return f"{size / 1024:.1f}KB"
    return f"{size}B"


def encode_rfc5987(value: str) -> str:
    safe = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~"
    return "".join(chr(b) if b in safe else f"%{b:02X}" for b in value.encode("utf-8"))


def content_disposition(name: str) -> str:
    ascii_name = "".join(
        ch if 0x20 <= ord(ch) <= 0x7E and ch not in '"\\' else "_" for ch in name
    ).strip() or "file"
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{encode_rfc5987(name)}"


def load_files() -> None:
    global total_size
    FILES_DIR.mkdir(parents=True, exist_ok=True)
    for meta_path in FILES_DIR.glob("*.json"):
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        file_id = meta.get("id", "") if isinstance(meta, dict) else ""
        if not FILE_ID_RE.match(file_id):
            continue
        blob = FILES_DIR / file_id
        if not blob.is_file():
            continue
        meta["size"] = blob.stat().st_size
        group_files[file_id] = meta
        total_size += meta["size"]


def list_files() -> list[dict]:
    return sorted(group_files.values(), key=lambda m: m.get("time", 0), reverse=True)


def files_payload() -> dict:
    return {"files": list_files(), "totalSize": total_size, "maxTotalSize": MAX_TOTAL_SIZE}


async def broadcast_files_changed(action: str, meta: dict) -> None:
    msg = json.dumps({
        "type": "files_changed",
        "cmd": action,
        "name": "系统",
        "text": meta.get("name", ""),
        "time": int(time.time() * 1000),
        "online": len(user_sessions),
    }, ensure_ascii=False)
    for ws in list(clients):
        try:
            await ws.send_str(msg)
        except (ConnectionResetError, ConnectionAbortedError):
            pass


async def list_files_handler(request: web.Request) -> web.Response:
    return web.json_response(files_payload())


async def upload_file_handler(request: web.Request) -> web.Response:
    async with upload_lock:
        return await _upload_file(request)


async def _upload_file(request: web.Request) -> web.Response:
    global total_size

    remaining = MAX_TOTAL_SIZE - total_size
    if remaining <= 0:
        return storage_full_response()

    limit = min(MAX_FILE_SIZE, remaining)
    declared = request.content_length
    if declared and declared > limit:
        return too_large_response() if limit == MAX_FILE_SIZE else storage_full_response()

    name = sanitize_file_name(request.query.get("name", ""))
    uploader = limit_text(request.query.get("uploader", ""), 32)
    sender_id = limit_text(request.query.get("senderId", ""), 64)

    data = await request.content.read(limit + 1)
    if len(data) > limit:
        return too_large_response() if limit == MAX_FILE_SIZE else storage_full_response()

    file_id = uuid.uuid4().hex
    meta = {
        "id": file_id,
        "name": name,
        "size": len(data),
        "uploader": uploader,
        "senderId": sender_id,
        "time": int(time.time() * 1000),
    }
    try:
        (FILES_DIR / file_id).write_bytes(data)
        (FILES_DIR / f"{file_id}.json").write_text(
            json.dumps(meta, ensure_ascii=False), encoding="utf-8"
        )
    except OSError:
        return web.json_response({"error": "上传失败"}, status=500)

    group_files[file_id] = meta
    total_size += meta["size"]
    await broadcast_files_changed("upload", meta)
    return web.json_response(meta, status=201)


def too_large_response() -> web.Response:
    return web.json_response(
        {"error": f"文件过大，单个文件上限 {format_size(MAX_FILE_SIZE)}"}, status=413
    )


def storage_full_response() -> web.Response:
    return web.json_response(
        {"error": f"群文件空间不足，总大小上限 {format_size(MAX_TOTAL_SIZE)}"}, status=507
    )


async def download_file_handler(request: web.Request) -> web.StreamResponse:
    file_id = request.match_info.get("id", "")
    meta = group_files.get(file_id) if FILE_ID_RE.match(file_id) else None
    if meta is None:
        raise web.HTTPNotFound
    return web.FileResponse(
        FILES_DIR / file_id,
        headers={"Content-Disposition": content_disposition(meta.get("name", "file"))},
    )


async def delete_file_handler(request: web.Request) -> web.Response:
    global total_size
    file_id = request.match_info.get("id", "")
    meta = group_files.get(file_id) if FILE_ID_RE.match(file_id) else None
    if meta is None:
        raise web.HTTPNotFound
    del group_files[file_id]
    total_size -= meta.get("size", 0)
    for target in (FILES_DIR / file_id, FILES_DIR / f"{file_id}.json"):
        try:
            target.unlink(missing_ok=True)
        except OSError:
            pass
    await broadcast_files_changed("delete", meta)
    return web.json_response({"ok": True})


async def broadcast(data: dict) -> None:
    data["online"] = len(user_sessions)
    msg = json.dumps(data, ensure_ascii=False)
    for ws in list(clients):
        try:
            await ws.send_str(msg)
        except (ConnectionResetError, ConnectionAbortedError):
            pass


async def websocket_handler(request: web.Request) -> web.WebSocketResponse:
    ws = web.WebSocketResponse()
    await ws.prepare(request)
    clients[ws] = {"name": "", "sender_id": ""}

    async for msg in ws:
        try:
            data = json.loads(msg.data)
        except json.JSONDecodeError:
            continue
        if not isinstance(data, dict):
            continue

        info = clients.get(ws)
        if info is None:
            continue

        if not info["name"]:
            n = data.get("name", "")
            sid = data.get("senderId", "")
            if not n or not sid:
                continue
            info["name"] = n
            info["sender_id"] = sid
            session = user_sessions.get(sid)
            if session:
                session["count"] += 1
                await ws.send_str(json.dumps({
                    "name": "系统",
                    "text": "已连接",
                    "online": len(user_sessions),
                }, ensure_ascii=False))
            else:
                user_sessions[sid] = {"name": n, "count": 1}
                await broadcast({
                    "name": "系统",
                    "text": f"{n} 加入了群聊",
                    "time": int(time.time() * 1000),
                })
            continue

        if data.get("cmd") == "rename":
            n = data.get("name", "")
            if not n:
                continue
            old_name = info["name"]
            info["name"] = n
            session = user_sessions.get(info["sender_id"])
            if session:
                session["name"] = n
            for cinfo in clients.values():
                if cinfo["sender_id"] == info["sender_id"]:
                    cinfo["name"] = n
            await broadcast({
                "name": "系统",
                "text": f"{old_name} 改名为 {n}",
                "time": int(time.time() * 1000),
            })
            continue

        if data.get("cmd") == "whoisonline":
            users = [s["name"] for s in user_sessions.values() if s["name"]]
            await ws.send_str(json.dumps({
                "type": "online_list",
                "users": users,
            }, ensure_ascii=False))
            continue

        text = data.get("text", "")
        if not text:
            continue
        data["name"] = info["name"]
        data["time"] = int(time.time() * 1000)
        await broadcast(data)

    info = clients.pop(ws, None)
    if info and info["name"] and info["sender_id"]:
        session = user_sessions.get(info["sender_id"])
        if session:
            session["count"] -= 1
            if session["count"] <= 0:
                del user_sessions[info["sender_id"]]
                await broadcast({
                    "name": "系统",
                    "text": f"{info['name']} 离开了群聊",
                    "time": int(time.time() * 1000),
                })
    return ws


async def static_handler(request: web.Request) -> web.FileResponse:
    path = request.path
    if path == "/":
        path = "/index.html"
    filepath = (ROOT / path.lstrip("/")).resolve()
    if not str(filepath).startswith(str(ROOT)):
        raise web.HTTPForbidden
    if filepath.is_file():
        return web.FileResponse(filepath)
    raise web.HTTPNotFound


def create_app() -> web.Application:
    global upload_lock
    upload_lock = asyncio.Lock()
    load_files()
    app = web.Application()
    app.router.add_get("/ws", websocket_handler)
    app.router.add_get("/api/files", list_files_handler)
    app.router.add_post("/api/files", upload_file_handler)
    app.router.add_get("/api/files/{id}", download_file_handler)
    app.router.add_delete("/api/files/{id}", delete_file_handler)
    app.router.add_get("/{tail:.*}", static_handler)
    return app


if __name__ == "__main__":
    app = create_app()
    print(f"Python server starting on :{PORT}")
    web.run_app(app, port=PORT)
