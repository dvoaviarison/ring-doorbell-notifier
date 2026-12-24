# Ring Doorbell Notifier
Simple, Gemini AI-powered ([Gemini](https://ai.google.dev/gemini-api/docs/models/gemini)) nodejs app that will let you skip the expensive subscription and
- Record motion videos directly on your **Mega drive**. Mega because it is the easiest and offers the best amount of free storage
- Serve recorded events, video streams, and JPEG previews to the A-Eye frontend.
- Serve Ring camera snapshots and battery levels and signal WebRTC live views and camera-speaker activation for the A-Eye Live tab; sessions expire automatically after five minutes and are stopped when the viewer leaves. Battery camera snapshots are cached by the Ring client for up to ten minutes to reduce battery drain.
- Send notification to **Slack** with the recorded video attached when motion is detected.
- Use AI to describe what your camera is seeing
- With this you can enjoy pretty much the same premium features of ring doorbells for totally FREE.
<img src="./docs/imgs/slack-notification.jpeg" alt="Slack notification with a video recording" width="400"/>

## Database diagram

The app stores data in MongoDB collections for account configuration, administrators, Ring ownership, video events, and browser push subscriptions. `pushCategories` and `megaSettings` are account-scoped records in the `configuration` collection, not separate collections. Up to 20 MEGA accounts are stored in the Ring owner's `megaSettings` record; legacy single-account `email` and `password` fields are read for migration and removed on save. The same record stores `accountUsage` snapshots (`email`, `spaceUsed`, `spaceTotal`, and `checkedAt`) written after notifications are delivered. Each video event records the MEGA account email used for its files. `GoogleIdentity` is a logical account reference rather than a collection; ownership participants and push subscription data are stored within their respective documents.

<!-- mermaid-checked: every attribute is `<type> <name> [<key>] ["<description>"]` with at most one of PK/FK/UK, no \n in descriptions, no {} in descriptions, every relationship label is double-quoted -->
```mermaid
erDiagram
    GoogleIdentity ||--o{ Configuration : "has settings"
    GoogleIdentity ||--o{ PushSubscription : "registers"
    GoogleIdentity |{--o| RingOwnership : "owns or joins"
    RingOwnership ||--o{ RingEvent : "has events"
    GoogleIdentity {
        string email PK
    }
    Configuration {
        ObjectId id PK
        string accountEmail FK
        string key
        string type "includes refreshToken, pushCategories, slackSettings, and megaSettings"
        mixed value "refresh token or category list when applicable"
        string botToken
        string channelId
        string signingSecret
        array accounts "MEGA accounts with email and password when type is megaSettings"
        array accountUsage "MEGA usage snapshots with email, used, total, and checkedAt when type is megaSettings"
    }
    RingOwnership {
        string id PK
        string ownerEmail
        array participants
        array invitations
        boolean releasing
    }
    RingEvent {
        ObjectId id PK
        string ringAccountId FK
        date timestamp
        string description
        string category
        string megaLink
        string megaAccountEmail "MEGA account used to store the event files"
        string cameraName
        string thumbnailLink
    }
    PushSubscription {
        ObjectId id PK
        string accountEmail FK
        string endpoint UK
        object subscription
        date updatedAt
    }
```

## How to run locally
- Install Node.js 22 or newer. Install FFmpeg if you want video thumbnails.
- Copy `.env.sample` to `.env` and set `MONGO_DB_CONNECTION_STRING`, `SESSION_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_ALLOWED_ORIGINS`, and `A_EYE_SESSION_SECRET`. To enable OAuth/MCP, also set `MCP_PUBLIC_ORIGIN` as described below. Register each allowed origin's `/auth/google/callback` URL as a Google OAuth redirect URI.
- Event chat uses `APP_AI_GEMINI_API_KEYS` and the separate `APP_AI_GEMINI_CHAT_MODEL` setting (sample: `gemini-3.5-flash-lite`); `APP_AI_GEMINI_MODEL` remains the video model. Chat uses the same MCP tools and account permissions as the API, even when remote MCP is disabled. Changes require explicit, single-use confirmation, valid for five minutes. Confirmations are held in memory: a restart invalidates them and multi-instance deployments need sticky routing. Saved credential access and changes, push subscription management, and starting WebRTC are excluded from chat; images and videos are not sent to Gemini. Questions, recent conversation, the user's IANA `timeZone`, permitted tool arguments and sanitized results are sent to Gemini. Do not enter passwords or tokens in chat. Event history contains at most 500 records with descriptions, identifiers, camera names, categories, localized timestamps and recording availability; storage links are not sent. Recording references are checked against those records. Model availability and Gemini quota depend on the configured account.
  - Callie's optional voice uses ElevenLabs. Set `ELEVENLABS_API_KEY` and `ELEVENLABS_VOICE_ID`; `ELEVENLABS_MODEL_ID` defaults to `eleven_turbo_v2_5`. The API key remains server-side, and the chat UI provides a Listen/Stop control for assistant replies.
- Run `npm install`, then `npm start`. The backend listens on `APP_SERVER_PORT` (default `3600`).
- Docker Compose publishes the backend on host loopback only. Use a trusted HTTPS reverse proxy for access from other devices.
- Sign in through A-Eye and configure one or more MEGA accounts under **Settings → Storage** before storing video uploads. Uploads use the configured account with the most cached free space, falling back to the next account if an upload fails. The free-space cache is refreshed asynchronously after notifications by the background cleanup check and saved in MongoDB with a `checkedAt` timestamp, so the selection survives restarts without probing every MEGA account before each upload or adding latency to notifications. Storage usage is reported as the combined total, and cleanup archives events across all configured accounts when their combined usage reaches 90%.
- A-Eye administrators are separate from Google Cloud IAM. The bootstrap admin defaults to `daniel.voaviarison@gmail.com`; set `A_EYE_ADMIN_EMAILS` to a comma-separated list to override it. Admins can add verified Google account emails through the Admin tab; these grants persist in MongoDB's `administrators` collection. Added users see the tab after signing in or refreshing. Admins can view all Ring tenants and invitees and add other admins. The app's capture endpoint requires an admin Google session, except for valid account-bound Slack commands.
- Each incoming request and its completion are logged with a request ID, method, route template, status, and duration. Failed responses and interrupted requests are logged as errors; query strings, bodies, and route parameter values are not logged.
- Ring notifications are claimed by account and event ID in MongoDB before processing, so repeated deliveries and restarts do not trigger the same event again. A doorbell press is processed separately from motion even if Ring uses the same event ID, and its recording retains a doorbell-press flag alongside its AI category. A failure after a claim is logged but not automatically retried.
- Live recordings use an enlarged FFmpeg RTP reorder queue and receive buffer to help with bursty or out-of-order video packets, including higher-bitrate 2K streams. Buffering cannot recover packets lost before they reach the recorder and may add latency.

## OAuth, REST and remote MCP

**Optional.** OAuth and MCP are enabled only when `MCP_PUBLIC_ORIGIN` is set. If it is unset or empty the server starts as before (cookie, TV and Slack authentication unchanged), logs that OAuth/MCP is disabled, ignores `Authorization` headers and answers `/mcp` with 404. If it is set but invalid (not an exact HTTPS origin, missing from `GOOGLE_ALLOWED_ORIGINS`, or no `A_EYE_SESSION_SECRET`), startup fails.

**HTTPS for bearer tokens.** Bearer-authenticated requests (MCP and REST) must arrive over HTTPS, determined from `req.secure` (Express `trust proxy` 1 and `X-Forwarded-Proto`). The only plain-HTTP exception is a direct loopback socket (`127.0.0.1`/`::1`, checked from the real socket address) carrying no `Forwarded`/`X-Forwarded-*`/`X-Real-IP` header, which is what the MCP helper's internal REST calls use. Other requests get `400`. This relies on the trusted proxy overwriting forwarded headers and being the only network path to the backend port; do not expose the container port directly. A development `http://localhost` issuer is allowed only outside production.

Browser and TV Google sign-in and Slack authentication remain unchanged. Remote MCP and API clients can instead use backend-issued OAuth 2.0 bearer tokens; Google tokens and browser cookies are not MCP bearer tokens. MCP clients can also use scoped automation keys as described below.

Set `MCP_PUBLIC_ORIGIN` to the exact externally visible HTTPS origin, without a path or trailing slash, for example `https://ring.example.com`. Include that origin in `GOOGLE_ALLOWED_ORIGINS` and register `https://ring.example.com/auth/google/callback` in Google Cloud. Only for local development/testing, set `NODE_ENV=development` (or `test`) and use an HTTP loopback origin such as `http://localhost:3600`. Startup fails if the origin or Google configuration is invalid. The reverse proxy must preserve the public Host header, terminate TLS, set `X-Forwarded-Proto: https`, and be the only network path to the backend port; direct untrusted access would allow spoofing forwarded headers. The backend trusts one proxy hop. Configure rate limits on registration and authorization at the proxy.

Point an MCP client at `https://ring.example.com/mcp`. Protected resource metadata is at `/.well-known/oauth-protected-resource/mcp`; authorization-server metadata is at `/.well-known/oauth-authorization-server`. The issuer is `MCP_PUBLIC_ORIGIN`, and the resource/audience is its `/mcp` URL. Clients dynamically register at `/oauth/register`, then use `/oauth/authorize` and `/oauth/token` with Authorization Code, S256 PKCE, and scope `access`. Only public clients (`token_endpoint_auth_method: none`) using authorization-code and optional refresh-token grants are supported. Redirects must be HTTPS or HTTP loopback; clients should register their exact callback URI. Login uses the verified Google session and displays an explicit consent screen. The `access` scope grants all actions permitted to that Google account, including admin actions where applicable; approve only trusted clients. Existing Ring membership, ownership, and admin checks still apply to every REST request.

Access tokens expire after 10 minutes. Clients that register `grant_types: ["authorization_code","refresh_token"]` (as the MCP SDK does) also receive a refresh token bound to the same client, grant and `${MCP_PUBLIC_ORIGIN}/mcp` audience. Refresh tokens are single-use and rotated on every refresh, and the chain has an absolute 30-day lifetime from consent (rotation does not extend it); after that the user must consent again. **Replay:** presenting an already-used refresh token returns `invalid_grant`, destroys that token and revokes the whole grant, so the newest refresh and access tokens stop working and the client must reauthorize. Concurrent refreshes race on an atomic Mongo update; only one wins and the other gets `invalid_grant`. Refresh requests asking for a different resource or client are rejected. Store tokens as secrets. A bearer token can also be sent as `Authorization: Bearer <token>` to REST endpoints, including from Postman. For Postman, register its callback URL first, select Authorization Code with PKCE (S256), set the authorization/token URLs above, client ID from registration, scope `access`, and resource to the public `/mcp` URL. Swagger's **Authorize** dialog accepts an already-issued bearer token; its ordinary browser cookie flow remains available. Swagger itself does not dynamically register a client or obtain a PKCE token.

OAuth clients, grants, sessions, codes and tokens are persisted in MongoDB's `oauthRecords` collection; verified account mappings are in `oauthAccounts`. Sensitive provider records and the persistent signing key are encrypted with a key derived from `A_EYE_SESSION_SECRET`; indexes contain hashes and expiry dates. Protect MongoDB and the secret, back them up together, and keep the secret consistent across replicas. Rotating that secret invalidates Google sessions and makes existing OAuth records unreadable: stop all instances, remove the `oauthRecords` and `oauthAccounts` collections, update the secret on every instance, then restart and re-register/re-authorize clients. This is a global reset, not selective token revocation.

### MCP tool coverage

The MCP server exposes the signed-in account's REST capabilities as tools, plus the doorbell resource described below:

- **Events and video:** `list_events`, `search_event_history`, `event_thumbnail`, `event_video` (ranged reads of up to 1 MiB; continue with the next byte `offset`), and `delete_events`, all scoped to the account's own events; `chat_about_events`.

`DELETE /events` and the destructive `delete_events` MCP tool accept `{ "ids": ["<event-id>"] }` with 1–100 unique IDs. They permanently delete matching events and their MEGA recordings and thumbnails. Results contain `deletedIds`, `failedIds`, and `notFoundIds`; failures return HTTP 500 and leave affected event records for retry. The MEGA account recorded on each event with files must still be among the configured accounts; restore those credentials before deleting files from an older account. Already-missing files are treated as deleted. Callie can propose event deletion, but it runs only after explicit confirmation.
- **Cameras:** `list_cameras`, `refresh_cameras`, `camera_snapshot`, `camera_battery`, `capture`, `ring_status`, and live control (`start_live_view`, `stop_live_view`, `activate_camera_speaker`).
- **Ring access and administration:** `get_ring_access`, `invite_member`, `accept_invitation`, `remove_member`, `leave_ring_account`, `list_tenants`, `list_admins`, `add_admin`. Owner/admin-only tools still enforce those checks on the backend.
- **Settings and secrets:** `get_slack_settings`, `set_slack_channel`, `update_slack_settings`, `get_storage_settings`, `get_storage_usage`, `update_storage_settings`, and the credential-revealing `get_slack_secrets` and `get_storage_secrets`.
- **Push:** `get_push_config`, `get_push_categories`, `set_push_categories`, `add_push_subscription`, `remove_push_subscription`.

**Explicit exceptions:** Ring login/MFA and Google/session sign-in are not exposed as MCP tools; they remain browser/TV flows. Browser cookies and Slack signatures cannot authenticate `/mcp`.

**Doorbell presses:** MCP clients can subscribe to the `ring://doorbell/presses/latest` resource. When Ring reports a doorbell press, the server sends the standard `notifications/resources/updated` notification; clients can then read the resource for the press details (`description`, `timestamp`, `cameraName`, and, when available, `eventId`). This is separate from browser push notifications. The resource contains only the latest press in server memory; it is not durable across server restarts and does not provide event history. MCP uses stateful Streamable HTTP sessions for subscriptions; clients must keep/reconnect with their MCP session. Sessions expire after 30 minutes without a request, and multi-instance deployments need sticky routing.

**Security warning:** an approved MCP client, and any agent using it, can read secrets and perform every action the authorizing account is allowed to (including owner and admin actions, and revealing Slack/MEGA credentials). Only approve trusted clients, and review the consent screen's client name and redirect URI.

### MCP automation keys

When remote MCP is enabled, an administrator can create, update permissions for, and revoke keys in A-Eye's **Admin → MCP automation keys** section. Choose a name, expiration (1–3650 days), and individual tool/resource permissions; read-only permissions are selected initially. Existing keys can be updated without rotating the key, though connected MCP clients may need to reconnect to discover newly granted tools or resources. Keys are bound to the creating administrator's account and remain subject to that account's Ring ownership and membership checks. Admin operations, credential access or changes, and Ring membership changes cannot be granted. A key cannot create or manage other keys.

Copy the key when it is created; it is displayed only once and only its hash is stored in MongoDB. Configure a compatible client to send `Authorization: Bearer <key>` to the public `/mcp` endpoint over HTTPS. Keys do not authenticate direct REST calls, and only selected tools/resources appear to the client. The `Receive Ring doorbell press events` permission grants access to the subscribable resource. Revocation and expiry apply to subsequent requests; an active stream may need to reconnect to observe revocation. Treat keys as passwords and revoke any exposed key. Availability of API-key support in a particular MCP client, including Muse, is not guaranteed.

Run `npm run test:oauth` and `npm run test:mcp` for focused tests.

## How to run with Docker Compose
- Copy `.env.sample` to `.env` and fill in the required values, including `MONGO_DB_CONNECTION_STRING` and a long random `SESSION_SECRET`.
- From the project directory, build and start the app:
```sh
docker compose pull
docker compose up -d
```
- Compose pulls the latest published image from Docker Hub. The published image supports `amd64` and 64-bit Raspberry Pi (`arm64`). Watchtower checks for updates every five minutes and restarts the app when a new image is available. Open `http://<raspberry-pi-address>:<APP_SERVER_PORT>` (default port `3600`). Recordings are kept in a Docker-managed volume.
- The Compose service uses the maintained `nickfedor/watchtower` image; the original `containrrr/watchtower` image may use a Docker API client too old for current Docker Engine versions.
- Watchtower requires access to `/var/run/docker.sock` so it can update containers. This grants it broad control over the Docker host; only use this configuration on a trusted machine.
- To view logs or stop the app:
```sh
docker compose logs -f
docker compose down
```
- To create a linux build and push to dockerhub. You then can deploy it in a free host like [railway](https://railway.app/dashboard) or [render](https://dashboard.render.com). Replace your username and the tag (e.g. v1.2.0)
```sh
docker buildx build --platform linux/amd64 -t username/ring-doorbell-notifier:tag .
docker push username/ring-doorbell-notifier:tag
```

Pushes to `main` automatically build and publish `dvoaviarison/ring-doorbell-notifier` to Docker Hub, starting with version `v3.0.0`. Add repository Actions secrets named `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` with your Docker Hub credentials (prefer an access token). The image is tagged with the `v`-prefixed GitVersion semantic version, `latest`, and the commit SHA. After a successful image push, the workflow creates a matching GitHub Release with automatically generated release notes. The separate Render deployment job targets the `render-production` GitHub Environment, so it can be held for reviewer approval before deploying the exact new image tag. Create that Environment in repository settings, configure required reviewers, and add its `RENDER_DEPLOY_HOOK_URL` environment secret containing the image-backed Render service's deploy hook URL. Configure the Render service to use `docker.io/dvoaviarison/ring-doorbell-notifier` and ensure Render has credentials to pull the Docker Hub image if it is private. GitVersion derives version increments from commit messages: `feat:` is a minor release, `fix:`, `perf:`, and `refactor:` are patch releases, and `BREAKING CHANGE:` or `!` after a Conventional Commit type is a major release. You can also use `+semver: major`, `+semver: minor`, or `+semver: patch`.

## TV sign-in

The A Eye webOS app can pair with a Google-authenticated phone using a short-lived, single-use request. The phone must confirm the code displayed on the TV before approving access. Pairing requests are held in memory for five minutes; a backend restart invalidates pending requests. Pairing requires requests to reach the same backend instance. The TV receives its own normal A Eye session only after approval. Deploy this backend update before enabling TV sign-in in the frontend.

## Troubleshooting
Sometimes the notifications do not work. Here are some suggestions
- Reconnect the Ring account through A-Eye or the Ring authentication endpoints.
- After adding or removing cameras in Ring, use **Settings → Ring account → Refresh devices** (owner only, `POST /cameras/refresh`). It reconnects the Ring account with its saved refresh token, re-discovers cameras, and replaces the event listener without asking for Ring credentials; a failure keeps the previous listener running.
- If the notification from ring is working but not for this app, go to the ring app > Control Center and remove all trusted devices
- If all notifications stopped even for the ring app, remove the doorbells from your account and add them back
