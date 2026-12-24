# Putting a reverse proxy in front of the app

The app speaks plain HTTP. TLS, and any public address, belong to your reverse proxy. The compose example binds the app to `127.0.0.1:3000` so nothing but a proxy on the same machine can reach it.

## An nginx example

`docs/nginx.example.conf` is a complete server block for an nginx of your own (change the upstream to where the app listens). `compose.proxy.example.yaml` adds an nginx container to the compose example with the same text inline as a Compose config (so no file is bind-mounted); a test compares the two. The upstream is `app:3000`, the compose service:

```sh
docker compose -f compose.example.yaml -f compose.proxy.example.yaml up -d --wait --wait-timeout 300
```

The proxy publishes `127.0.0.1:8080` by default (set `PHAROS_PROXY_PUBLISH` to change it); sign in at <http://localhost:8080>. The block listens on plain port 80 inside the container. For a public site add your own `listen 443 ssl` and certificate lines, or terminate TLS in front of this container, and remove the `ports` entry of the `app` service from `compose.example.yaml` so the app is reachable only through the proxy. The proxy service has `restart: true` under `depends_on`, because nginx resolves `app` once at start: when the app container is recreated, Compose restarts the proxy too, so it does not answer 502 from a stale address. With an nginx of your own, reload it after the app is recreated.

What the example sets, and why each one matters:

| Setting | Why |
| ------- | --- |
| `proxy_set_header Host $http_host` | The app refuses a write whose `Origin` header names a different host than the request's `Host` (a 403 `cross_site` check that protects against requests from other sites). A proxy that rewrites `Host` to the upstream's name (`app:3000`) makes every sign-in and every action fail. Pass the host the browser used, with its port. |
| `proxy_http_version 1.1` and `proxy_set_header Connection ""` | Lets nginx keep connections to the app open (`keepalive 16` in the upstream). |
| `X-Forwarded-For` and `X-Forwarded-Proto` | Passed on for your own logs. The app does not read them and takes no decision from them. |
| `client_max_body_size 8m` | An enqueue or a message may carry up to 1,048,576 characters of JSON, which can be a few megabytes of UTF-8; nginx's default of 1 MB would refuse a large one with a 413. |
| `limit_req_zone ... zone=dbos_ui_sign_in ... rate=10r/m`, `limit_req ... burst=5 nodelay` on `/api/auth/login` and `/api/auth/oidc/login`, `limit_req_status 429` | The app throttles local sign-in per username (5 failures in 15 minutes, then 429 with `Retry-After`) and runs at most 2 password checks at once, but it cannot tell clients apart without a trusted-proxy setting. This limits each client address to 10 sign-in attempts a minute after a burst of 5. Behind another proxy or a load balancer, `$binary_remote_addr` is that proxy's address: use the real client address there (`set_real_ip_from` and `real_ip_header`) or one client's flood throttles everyone. |
| `proxy_read_timeout 60s` | The app's own limits are 10 seconds per read and 30 seconds per action by default, so a minute leaves room for raised settings. If you raise `PHAROS_ACTION_TIMEOUT_SECONDS` or `PHAROS_STATEMENT_TIMEOUT_SECONDS` above 60, raise this too, or nginx answers 504 before the app does. |

## Buffering and compression

The app has no streaming route. Live updates are plain polling requests (the list every 5 seconds, a running workflow's detail every 2 seconds, the overview every 30 seconds, all configurable), each answered with a complete JSON reply, so nginx's default buffering and compression settings are correct and the example does not turn either off. If a route that streams is added in a later release, this page will name it and the setting it needs.

## What every proxy must do

- Serve the app over HTTPS, or give people `http://localhost`. The session cookie is `Secure`, so a browser drops it on any other plain-HTTP address and sign-in cannot work.
- Pass the original `Host` header, as above, and do not change the path: the app decides access on the decoded path.
- Request bodies: the app reads at most 64 KiB on the sign-in routes and 16 MiB elsewhere and answers 413 past that, counting the bytes it actually receives, so a chunked or HTTP/2 body without `Content-Length` is limited the same way. `client_max_body_size` in front of it is a first, cheaper limit.
- Add `Strict-Transport-Security` on the HTTPS site if you want it; the app speaks plain HTTP and cannot. The app itself sends `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy` and `Cache-Control` on every page and API answer (see [security-review.md](security-review.md)); the static files under `/assets` and Nitro's own error page for an unhandled exception do not carry them. Add them in the proxy too if you want them there.
- With `oidc` sign-in, the address in `PHAROS_OIDC_REDIRECT_URL` must be the public address of the proxy (`https://<your host>/api/auth/oidc/callback`), registered exactly at the provider.
- Do not add your own authentication in front of `/health` if a load balancer probes it: it answers `200` with `{"status":"ok","version":"..."}` without a session once the app is ready.

## How this is tested

`scripts/verify-quick-start.sh` runs the README quick start, then runs the command above (the same two compose files), puts this nginx configuration in front of the app and, through the proxy, checks that `/health` answers 200 with `{"status":"ok"}`, that the admin signs in (a POST whose `Origin` names the proxy's host, which only works when `Host` is passed on) and that the session is the admin's. It does not test TLS, a browser or a differing `Host`.
