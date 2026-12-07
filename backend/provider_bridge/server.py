"""HTTP entry point for the Melodex provider adapter."""

from __future__ import annotations

import json
import logging
import os
import sys
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


BACKEND_ROOT = Path(__file__).resolve().parents[1]
VENDOR_ROOT = BACKEND_ROOT / "third_party" / "charles-musicdl"
sys.path.insert(0, str(VENDOR_ROOT))

from provider_bridge.account import verify  # noqa: E402
from provider_bridge.app import lyric, resolve, search, source_status  # noqa: E402
from provider_bridge.chorus_lookup import chorus  # noqa: E402
from provider_bridge.collections import collection  # noqa: E402
from provider_bridge.qr import check as qr_check  # noqa: E402
from provider_bridge.qr import create as qr_create  # noqa: E402
from provider_bridge.suggest import suggest  # noqa: E402


def _required_environment(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"{name} is required")
    return value


class RequestHandler(BaseHTTPRequestHandler):
    server_version = "MelodexProvider/1"

    def do_GET(self):
        if self.path != "/health":
            self._write_json(HTTPStatus.NOT_FOUND, {"error": "not found"})
            return
        self._write_json(HTTPStatus.OK, {
            "status": "ok",
            "provider": "CharlesPikachu/musicdl",
            "commit": "b4cecd9d450ede6f5c8d4df08763668256dfee58",
            "license": "Apache-2.0",
            "capabilities": [
                "search", "resolve", "media", "lyrics", "chorus", "collections", "qr_login",
                "account_verify", "suggest",
            ],
            # 各源最近一次请求的观测状态(限流/凭证过期/未取到下载地址都会在这里体现)。
            "sources": source_status(),
        })

    def do_POST(self):
        handlers = {
            "/v1/search": search,
            "/v1/resolve": resolve,
            "/v1/lyric": lyric,
            "/v1/chorus": chorus,
            "/v1/collections": collection,
            "/v1/account/verify": verify,
            "/v1/qr/create": qr_create,
            "/v1/qr/check": qr_check,
            "/v1/suggest": suggest,
        }
        handler = handlers.get(self.path)
        if handler is None:
            self._write_json(HTTPStatus.NOT_FOUND, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 1024 * 1024:
                raise ValueError("invalid request size")
            payload = json.loads(self.rfile.read(length))
            if not isinstance(payload, dict):
                raise ValueError("request body must be a JSON object")
            if handler is search:
                result = handler(payload, work_dir=self.server.work_dir)
            else:
                result = handler(payload)
        except ValueError as error:
            self._write_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
            return
        except Exception as error:
            self.log_error("provider request failed: %s", error)
            self._write_json(HTTPStatus.BAD_GATEWAY, {"error": "provider request failed"})
            return
        self._write_json(HTTPStatus.OK, result)

    def _write_json(self, status: HTTPStatus, payload: dict):
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status.value)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class ProviderServer(ThreadingHTTPServer):
    def __init__(self, address, handler, work_dir: str):
        super().__init__(address, handler)
        self.work_dir = work_dir


def main():
    host = _required_environment("MELODEX_PROVIDER_HOST")
    port = int(_required_environment("MELODEX_PROVIDER_PORT"))
    work_dir = _required_environment("MELODEX_PROVIDER_WORK_DIR")
    # 适配层的诊断日志(如 QQ 被限流/凭证过期/未发放下载地址)必须可见,不能静默。
    logging.basicConfig(
        level=os.environ.get("MELODEX_PROVIDER_LOG_LEVEL", "INFO").strip().upper() or "INFO",
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    ProviderServer((host, port), RequestHandler, work_dir).serve_forever()


if __name__ == "__main__":
    main()
