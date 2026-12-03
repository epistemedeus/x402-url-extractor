"""Receive unsigned mounted quotes using aiohttp's default header limits."""

import asyncio
import json
import os
import sys
from urllib.parse import urlsplit

import aiohttp
from yarl import URL


async def main(base, routes):
    parsed = urlsplit(base)
    if parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or parsed.username:
        raise ValueError("expected a loopback merchant")
    if aiohttp.__version__ != "3.14.5":
        raise RuntimeError(f"expected aiohttp 3.14.5, got {aiohttp.__version__}")

    responses = []
    host = os.environ.get("AIOHTTP_QUOTE_HOST")
    origin = os.environ.get("AIOHTTP_QUOTE_ORIGIN")
    headers = {"accept-encoding": "identity", "connection": "close",
               "user-agent": "SameDayDesk-Pilot-QA/1.0", "x-pilot-qa": "1"}
    if host:
        headers.update({"host": host, "x-forwarded-proto": "https"})
    if origin:
        headers["origin"] = origin
    async with aiohttp.ClientSession() as client:
        for case in routes:
            request = {"route": case} if case.startswith("/") else json.loads(case)
            route = request["route"]
            method = request.get("method", "GET")
            body = request.get("body")
            if not route.startswith("/") or method not in ("GET", "HEAD", "POST"):
                raise ValueError("expected an absolute request path")
            url = URL(base + route, encoded=True)
            try:
                request_headers = {**headers, **request.get("headers", {})}
                async with client.request(method, url, headers=request_headers, json=body, allow_redirects=False) as response:
                    quote_fields = [(name, value) for name, value in response.raw_headers
                                    if name.lower() == b"payment-required"]
                    if response.status != 402:
                        payload = await response.json()
                        responses.append({
                            "status": response.status,
                            "code": payload.get("code"),
                            "charged": payload.get("charged"),
                            "paymentHeaders": sum(name.lower() in (b"payment-required", b"www-authenticate")
                                                  for name, _ in response.raw_headers),
                        })
                        continue
                    [(name, value)] = quote_fields
                    version = response.version
                    status_line = f"HTTP/{version.major}.{version.minor} {response.status} {response.reason}\r\n"
                    field_bytes = sum(len(key) + len(val) + 4 for key, val in response.raw_headers)
                    responses.append({
                        "status": response.status,
                        "lineBytes": len(name) + len(value) + 4,
                        "headerBlockBytes": len(status_line.encode("ascii")) + field_bytes + 2,
                    })
                    await response.read()
            except aiohttp.ClientResponseError as error:
                if error.status != 400 or "more than 8190 bytes" not in error.message:
                    raise
                responses.append({"status": None, "limit": 8190})
    print(json.dumps({"python": sys.version.split()[0], "aiohttp": aiohttp.__version__, "responses": responses}))


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1], sys.argv[2:]))
