# tyk-ip-plugin

A Node.js gRPC plugin for [Tyk API Gateway](https://tyk.io) that enforces per-key IP allowlisting. It runs as a `postAuthenticationPlugins` hook, reads `allowed_ips` from the API key's `meta_data`, and compares it against the client's real IP (extracted from `X-Forwarded-For` as set by an upstream ALB). Requests from allowed IPs pass through; all others receive a `403 Forbidden`.

---

## How it works

```
Client → ALB (adds X-Forwarded-For) → Tyk Gateway → postKeyAuth hook → gRPC Plugin
                                                                              │
                                                            read allowed_ips from key metadata
                                                                              │
                                                             ┌────────────────┴───────────────┐
                                                             │ IP match?                       │
                                                           ✅ YES                           ❌ NO
                                                        200 OK                          403 Forbidden
```

1. Tyk authenticates the API key and resolves its session metadata.
2. The `postAuthenticationPlugins` hook dispatches to this gRPC plugin.
3. The plugin reads `allowed_ips` from `object.metadata` (populated by Tyk after auth).
4. The client IP is extracted from the first entry of the `X-Forwarded-For` header (set by ALB).
5. If the IP is in the allowlist, the request passes. Otherwise it is blocked with a `403`.

> **Key insight:** `return_overrides` must be nested inside `object.request`, not at the root of the returned gRPC object. Placing it at the root causes gRPC serialisation to silently ignore it, and Tyk passes the request through regardless.

---

## Requirements

- Node.js v18+
- Tyk Gateway 5.x (tested on 5.1.12) with OAS API format
- Tyk Dashboard (Docker or Tyk Cloud hybrid)
- The following Tyk coprocess proto files (see [Setup](#setup))

---

## Project structure

```
tyk-ip-plugin/
├── server.js                          # gRPC plugin server
├── coprocess_object.proto             # Tyk coprocess proto files
├── coprocess_common.proto
├── coprocess_mini_request_object.proto
├── coprocess_response_object.proto
├── coprocess_return_overrides.proto
├── coprocess_session_state.proto
└── package.json
```

---

## Setup

### 1. Clone and install

```bash
git clone https://github.com/your-username/tyk-ip-plugin.git
cd tyk-ip-plugin
npm install
```

### 2. Download Tyk proto files

```bash
BASE=https://raw.githubusercontent.com/TykTechnologies/tyk/master/coprocess/proto

curl -O $BASE/coprocess_object.proto
curl -O $BASE/coprocess_common.proto
curl -O $BASE/coprocess_mini_request_object.proto
curl -O $BASE/coprocess_response_object.proto
curl -O $BASE/coprocess_return_overrides.proto
curl -O $BASE/coprocess_session_state.proto
```

### 3. Configure Tyk Gateway

Add the following to your `tyk.conf`:

```json
{
  "coprocess_options": {
    "enable_coprocess": true,
    "coprocess_grpc_server": "tcp://localhost:5555"
  }
}
```

> If your gateway runs in Docker, use `tcp://host.docker.internal:5555` instead of `localhost`.

### 4. Start the plugin server

```bash
node server.js
# ✅ gRPC plugin server running on port 5555
```

---

## Tyk API definition

Configure your Tyk OAS API definition to use `postAuthenticationPlugins` with `grpc` driver:

```json
"middleware": {
  "global": {
    "pluginConfig": {
      "driver": "grpc"
    },
    "postAuthenticationPlugins": [
      {
        "enabled": true,
        "functionName": "PostKeyAuth",
        "path": ""
      }
    ],
    "contextVariables": {
      "enabled": true
    }
  }
}
```

The `functionName` value (`PostKeyAuth`) must match exactly what the plugin server registers as its hook handler.

---

## Setting `allowed_ips` on a key

When creating or updating a key via the Tyk Dashboard API, set `allowed_ips` in `meta_data`:

```bash
curl -X POST http://localhost:3000/api/keys \
  -H "authorization: YOUR_DASHBOARD_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "alias": "my-key",
    "rate": 1000,
    "per": 60,
    "quota_max": -1,
    "meta_data": {
      "allowed_ips": "203.0.113.42,198.51.100.10"
    },
    "access_rights": {
      "YOUR_API_ID": {
        "api_id": "YOUR_API_ID",
        "api_name": "your-api-name",
        "versions": ["Default"]
      }
    }
  }'
```

Multiple IPs are comma-separated. If `allowed_ips` is absent or empty, the request is blocked by default (fail-safe).

---

## Testing with Postman (simulating ALB)

In a real setup the ALB injects `X-Forwarded-For` automatically. To simulate this in Postman, add the header manually:

| Header | Value |
|---|---|
| `Authorization` | your API key |
| `X-Forwarded-For` | `203.0.113.42` (simulated client IP) |

**Expected results:**

| `X-Forwarded-For` | `allowed_ips` on key | Response |
|---|---|---|
| `203.0.113.42` | `203.0.113.42` | `200 OK` |
| `203.0.113.42` | `1.2.3.4` | `403 Forbidden` |
| `203.0.113.42, 10.0.0.1` | `203.0.113.42` | `200 OK` (first IP extracted) |
| *(none)* | `127.0.0.1` | `200 OK` (falls back to loopback) |
| *(none)* | `1.2.3.4` | `403 Forbidden` |

---

## Hybrid setup (local gateway + Tyk Cloud dashboard)

In a hybrid setup the plugin runs on the same machine as the local gateway. No changes to `server.js` are needed — only the `tyk.conf` differs:

```json
"coprocess_options": {
  "enable_coprocess": true,
  "coprocess_grpc_server": "tcp://localhost:5555"
}
```

Key metadata set in Tyk Cloud Dashboard syncs down to the local gateway via MDCB, so `object.metadata` is populated correctly on every request.

```
Tyk Cloud Dashboard
        │  API defs · keys · policies
        │  synced via MDCB/RPC
        ▼
Local Tyk Gateway ──── gRPC ────▶ Node.js Plugin (localhost:5555)
        │
        ▼
   Upstream API
```

---

## Plugin behaviour reference

| Condition | Response |
|---|---|
| `allowed_ips` not set on key | `403 Forbidden: no allowed_ips configured on this key` |
| Client IP not in allowlist | `403 Forbidden: IP x.x.x.x is not allowed` |
| Client IP in allowlist | Request passes through to upstream |

---

## Key implementation notes

- **`return_overrides` placement** — must be at `object.request.return_overrides`, not `object.return_overrides`. The root-level field is silently ignored by Tyk's gRPC deserialisation.
- **Metadata source** — `object.metadata` (top-level) is populated at the `postAuthenticationPlugins` stage. `object.session.meta_data` exists but may differ depending on Tyk version.
- **IP extraction** — always takes the first entry from `X-Forwarded-For` since ALB appends its own IP after the client IP: `X-Forwarded-For: <client>, <alb>`.
- **Tyk OAS vs Classic** — `return_overrides` blocking via gRPC coprocess works in Tyk OAS 5.x only when correctly nested inside `object.request`. Classic API format also works with the same nesting.

---

## Dependencies

| Package | Purpose |
|---|---|
| `@grpc/grpc-js` | gRPC server |
| `@grpc/proto-loader` | Load `.proto` definitions at runtime |

---

## License

MIT
