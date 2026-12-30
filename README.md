# containerized-browser

Run several independent desktop Chrome profiles in **one container**. Each agent
gets a bearer token for one browser. Operators create tokens, watch tabs
live and answer requests to fill individual fields. A management agent can
provision browsers through the same REST API with a separate key.

## How it works

~~~text
Dashboard login ────┐
Management key ─────┼── Node gateway, port 8080 ── token registry
Agent bearer token ─┘      │
                           ├── A • Chrome + Xvfb + Patchright • profile A
                           └── B • Chrome + Xvfb + Patchright • profile B
                                   │
                              Egress proxy ── public HTTP/HTTPS
~~~

The gateway starts a private browser process on first use or live view. Each
has its own X display, Chrome data directory, CDP loopback endpoint and Unix
sockets. By default, unprivileged unshare creates separate user, PID, IPC and
network namespaces for each token. A helper enables loopback and drops its
namespace capabilities before starting Node. Chrome runs headful with its
sandbox enabled in this mode. Patchright controls tabs. An independent CDP client streams
only the tabs the operator watches. Closing a viewer leaves the task running.

The container uses no Kubernetes API, service account token, Docker socket,
host path, or privileged sidecar. The application never creates pods. Operators
can issue more tokens than the number of concurrently active Chrome processes.
The default is 100 tokens, three active browsers and a 15-minute idle timeout.

**Security boundary.** All profiles share the outer container, filesystem UID,
kernel and resource limits. These controls separate normal browser activity
and limit network access. A compromised native process could still affect
other profiles. Use separate deployments for mutually hostile tenants. A site
may correlate visits by external IP. Enabling page JavaScript gives that token
access to data and actions available to scripts on signed-in pages.

## Upgrade from v5

This release breaks the shared-password protocol. Create a fresh dashboard
password and issue a token per agent. The old password cookie, Basic auth,
URL tokens, POST /exec and external /cdp connections are gone. Convert scripts
to the [action API](./GUIDE.md) and keep control flow in your client. Review
old credentials and replace them if previously shared or printed in logs.
Use a new state volume. Existing running Chrome sessions are not migrated.

## Kubernetes

Use your own deployment configuration with one application container and
one writer per state volume. Mount persistent storage at /state and writable
temporary storage at /tmp. Run as UID 1000, drop all capabilities, disable
privilege escalation and service account token mounting, and use a read-only
root filesystem. Supply AUTH_PASSWORD and optionally MANAGEMENT_KEY from a
Secret. The service listens on port 8080.

The default `BROWSER_ISOLATION=namespace` requires Linux amd64 nodes with
unprivileged user namespaces and a compatible seccomp profile such as
[src/lib/chrome-seccomp.json](./src/lib/chrome-seccomp.json). The gateway
checks support at startup and never switches modes automatically.

For nodes that prohibit unshare, **`BROWSER_ISOLATION=landlock` provides
weaker isolation**. Use it only with trusted operators and agents. It runs
under `RuntimeDefault` when the runtime permits [Landlock](https://docs.kernel.org/userspace-api/landlock.html)
ABI 6 or later. It requires no custom node profile. Chrome runs with
`--no-sandbox`, disabling its native renderer sandbox. Processes share the
container's PID, IPC and network namespaces. A compromised renderer could
therefore have a greater impact than in the default mode.

In this mode a launcher confines Chrome's file access to selected system
paths, its own profile and temporary directory. It restricts signals, scopes
abstract Unix sockets, and limits TCP binds and connections to the assigned
debugging and proxy ports respectively. Each display requires its own X11
cookie. The engine closes Chrome over its control connection and releases
the X display when shutting down. This also works when process signals are
restricted. The launcher reaps orphaned processes. If a stuck process cannot
be stopped, the gateway exits to let the runtime clean up the container.
Use a restart policy. A restart interrupts other live sessions and resumes
pending deletions from the state volume.

Landlock filters TCP ports only, leaving destination IPs and UDP outside
these rules. Enforce network policy for DNS and public HTTP/HTTPS egress,
block private destinations, and expose only the gateway. The launcher
refuses to start Chrome if it cannot apply the requested restrictions.

For remote access use a dedicated TLS origin, set PUBLIC_ORIGIN to that exact
HTTPS origin and preserve Host and WebSocket upgrades. Protect the dashboard
and management routes at ingress, set request limits and restrict egress at
the network layer as well.

## Docker

The following example uses the default namespace mode. From this repository
run the following after setting the two credentials in your shell or through
a secret manager. The password must have at least 12 characters. Use a separate
high-entropy key of at least 32 characters. Omit MANAGEMENT_KEY to disable
key-based management.

~~~bash
export AUTH_PASSWORD="$(openssl rand -hex 24)"
export MANAGEMENT_KEY="$(openssl rand -hex 32)"
docker run -d --name cb --init --read-only --tmpfs /tmp:size=1g \
  --cap-drop ALL --security-opt no-new-privileges \
  --security-opt seccomp=./src/lib/chrome-seccomp.json \
  --memory=5g --cpus=4 --pids-limit=1024 \
  -p 127.0.0.1:8080:8080 -v cb-state:/state \
  -e AUTH_PASSWORD -e MANAGEMENT_KEY unknownpgr/containerized-browser:v13
~~~

Keep the operator credentials private. The service never logs them. If you
only have the image, [BOOTSTRAP.md](./BOOTSTRAP.md) shows how to extract the
profile. The version is visible in the boot log, GET /version, the dashboard,
the live viewer and the image's org.opencontainers.image.version label.

## Credentials and lifecycle

| Credential | Allowed operations |
|---|---|
| Dashboard password | POST /login sets a random eight-hour HttpOnly, SameSite=Strict session cookie. The session allows token management, live views, answering input requests and logout. |
| Management key | Bearer access to /management/tokens and GET /version. Can issue new agent tokens. Cannot read their existing secrets, view streams or operate browsers directly. |
| Agent token | Bearer access to its own /actions, /session, /session/reset, /files and GET /version. |
| Public | GET /guide and the sign-in form. |

The dashboard shows each browser's name and status. Select **New agent token**,
then copy the secret immediately. Only its SHA-256 digest is stored. The server
chooses the browser from the authenticated token. Clients never supply a
profile path or choose a different browser by ID. A live view follows the
agent's current tab and also offers pinning and a grid of all tabs.

- **Idle** stops Chrome after inactivity without viewers or a pending input
  request. Persistent site data, history and the token remain in /state.
  Tab IDs, open connections and in-memory files expire. Session-only cookies
  follow Chrome's normal lifetime.
- **Reset** stops the browser and erases its profile, files and action history.
  The same credential opens a fresh profile on next use.
- **Revoke** immediately invalidates the token, interrupts requests, disconnects
  viewers and shuts down its proxy and browser processes. The API acknowledges
  deletion after removing the profile, temporary directory and registry entry.
  Interrupted cleanup is retried, including on restart. This is filesystem
  deletion. External backups, storage snapshots and data already sent to
  clients or websites have their own retention policies.

## Enter a password or other text

Use a standard token with **Allow JavaScript in web pages** unchecked. The
agent can [request a field](./GUIDE.md#ask-the-operator-to-fill-a-field) on an
HTTPS page. The dashboard shows **Review input** for that browser. Open it,
check the site, form destination and field type, then choose **Fill field**
or **Decline**. Each request expires after five minutes. Only a signed-in
dashboard user can answer. The first answer closes the request for all viewers.

The live view accepts up to 4096 characters for the requested field. It has
no general keyboard or mouse control. The gateway forwards the answer through
a separate same-origin POST to the browser worker. The request status and
action history omit the answer. Keep request body logging off at the
ingress. The worker checks the original tab, page, form destination and
element again before filling. It dispatches input and
change events without submitting the form.

**Only enter passwords on trusted sites and for trusted agents.** The site
can read the input and may immediately act on it. Use a password field. Other
text can appear in screenshots, snapshots and live views. The agent cannot
read the page through actions while the original password field remains
populated, but it can click or press Enter to submit. This protection cannot
prevent a website from copying or displaying the value elsewhere, including
in URLs. After sign-in the agent can use the authenticated session.

## REST management API

Use a management key as a bearer token. The dashboard uses the same endpoints
with its session cookie. A management key is highly privileged because it can
mint tokens, reset profiles and permanently delete them.

| Method | Path | Success |
|---|---|---|
| GET | /management/tokens | 200 with capacity, concurrent browser limit and tokens |
| POST | /management/tokens | 201 with id, name, createdAt, evaluate and the one-time token |
| GET | /management/tokens/{id} | 200 with metadata, status and inputPending |
| POST | /management/tokens/{id}/reset | 204 once the old profile is erased |
| DELETE | /management/tokens/{id} | 204 once revoked and erased |

~~~bash
CB_URL=http://127.0.0.1:8080
curl -fsS "$CB_URL/management/tokens" \
  -H "Authorization: Bearer $MANAGEMENT_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Research","evaluate":false}'
~~~

Store the returned token securely and give only that secret and the URL to
the designated agent. Keep the separate id for administration. Subsequent
reads never return the secret. With ID set to the returned id:

~~~bash
curl -fsS "$CB_URL/management/tokens/$ID" -H "Authorization: Bearer $MANAGEMENT_KEY"
curl -fsS -X POST "$CB_URL/management/tokens/$ID/reset" -H "Authorization: Bearer $MANAGEMENT_KEY"
curl -fsS -X DELETE "$CB_URL/management/tokens/$ID" -H "Authorization: Bearer $MANAGEMENT_KEY"
~~~

Names are required (1–64 characters). Page JavaScript is off by default.
Missing credentials return 401, insufficient permissions 403, unknown IDs 404,
capacity or in-progress conflicts 409 and rate limits 429. If a cleanup request
fails, check the resource before retrying. A pending token remains unusable.

## Browser API

Send one JSON command or a batch. This request assumes CB_TOKEN is an agent
credential. See [GUIDE.md](./GUIDE.md) for the full command list, file transfer,
action recording and script examples. GET /guide serves the matching manual.

~~~bash
curl -fsS "$CB_URL/actions" -H "Authorization: Bearer $CB_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '[{"action":"goto","url":"https://example.com/"},{"action":"title"}]'
~~~

## Configuration and limits

| Variable | Default | Use |
|---|---|---|
| AUTH_PASSWORD | required | Dashboard login only |
| MANAGEMENT_KEY | disabled | Separate REST management key |
| PUBLIC_ORIGIN | loopback HTTP | Exact HTTPS dashboard origin without trailing slash. Enables Secure cookies. |
| BROWSER_ISOLATION | namespace | `namespace` or the opt-in `landlock` mode with reduced isolation. See [Kubernetes](#kubernetes) before enabling it. |
| MAX_TOKENS | 100 | Maximum saved profiles, up to 10000 |
| MAX_BROWSERS | 3 | Maximum simultaneous Chrome processes, up to 100. Size the container accordingly. |
| IDLE_SECONDS | 900 | Idle shutdown interval, 1–86400 seconds |
| EGRESS_ALLOW_HOSTS | unset | Comma-separated exact DNS names. Set this for a restricted destination set. |
| EGRESS_DENY | unset | Additional IPv4 CIDRs such as your publicly routed infrastructure |
| VIEW_WIDTH, VIEW_HEIGHT | 1920, 1080 | Virtual screen dimensions |
| VIEW_QUALITY | 60 | JPEG quality |
| TZ, LANG | UTC, C.UTF-8 | Browser timezone and locale |

In the default mode each browser namespace has only loopback. In both modes
a local bridge uses a private Unix
socket to reach the egress proxy. The proxy accepts HTTP on 80 and CONNECT
on 443, resolves A records, rejects non-public addresses and connects to a
validated numeric IP. The proxy rejects IPv6, arbitrary ports and UDP.
A host allowlist restricts proxy destinations. It cannot inspect traffic
inside an encrypted tunnel. Add your own public infrastructure to EGRESS_DENY.
Use external controls for bandwidth, abusive traffic and stronger isolation.

A browser accepts one request at a time. Login is limited to 15 attempts per
minute per peer address, management to 240 requests per minute per instance,
and agent calls to 120 per minute per token. Up to 16 viewers can connect.
Use an ingress limit appropriate to your deployment, particularly when
multiple users share a proxy address. The limits on memory, CPU and disk
apply to the whole container. Monitor the persistent volume and keep free
space available for registry updates and Chrome profiles.

## Development

Application code lives in [src/](./src/). The gateway starts in
[src/server.js](./src/server.js) and each browser runs [src/browser.js](./src/browser.js).
Shared modules and the isolation helpers live in [src/lib/](./src/lib/).
The dashboard and viewer are in [src/public/](./src/public/).
Run the following commands from the repository root.

~~~bash
npm ci
npm test
docker build -t cb-dev .
scripts/smoke.sh cb-dev dev
scripts/smoke.sh cb-dev dev landlock
~~~

The root [Dockerfile](./Dockerfile) has three stages. Ordinary builds compile
both isolation helpers in `helper` and assemble the service in `runtime` using
the published Chrome image pinned by digest. BuildKit skips `chrome-base`
unless you select it explicitly. To test the base locally, run
`docker build --platform linux/amd64 --target chrome-base -t cb-base-dev .`.

Run [scripts/build-base.sh](./scripts/build-base.sh) only to publish a new
Chrome base and update the runtime pin. [scripts/release.sh](./scripts/release.sh)
builds and tests the versioned service image before publishing and pinning
it in the docs. See [AGENTS.md](./AGENTS.md) for the release procedure.

## Release notes

| version | date | changes |
|---------|------------|---------|
| v13 | 2026-12-30 | Standard agents can request input for an HTTPS form field. Operators can fill or decline in the live viewer. The agent receives a status, and page reads pause while a supplied password remains in the field. |
| v12 | 2026-12-26 | Fixed Landlock mode shutdown on runtimes that restrict process signals. Token revocation now closes Chrome and releases its display even during startup. |
| v11 | 2026-12-26 | Added opt-in `BROWSER_ISOLATION=landlock` for Linux runtimes that prohibit user namespaces. It requires Landlock ABI 6 and disables Chrome's native sandbox. The default namespace mode is unchanged. |
| v10 | 2026-12-26 | Removed the bundled Kubernetes manifest. The single-container runtime and deployment requirements are unchanged. |
| v9 | 2026-12-26 | Consolidated the Chrome base and service builds in the root Dockerfile. Use `--target chrome-base` to build the base separately. Ordinary builds still use the pinned Chrome 158.0.8127.36 image. |
| v8 | 2026-12-26 | Removed the CLAUDE.md import file. Repository instructions remain in AGENTS.md. Browser behavior is unchanged. |
| v7 | 2026-12-26 | Moved application code, web pages and Chrome settings into `src/`. The seccomp profile is now at `src/lib/chrome-seccomp.json` in the repository and `/app/src/lib/chrome-seccomp.json` in the image. The browser and management APIs are unchanged. |
| v6 | 2026-12-26 | One container now serves separate token-owned Chrome profiles with a dashboard, live views and a management-key REST API. Revocation disconnects clients and erases browser state. Structured actions and optional in-page JavaScript replace server-side code execution and external CDP. Includes a single-pod Kubernetes manifest, sandboxed Chrome, filtered egress and a new seccomp requirement. See the upgrade guide above. |
| v5 | 2026-11-19 | The browser is now Google Chrome 158.0.8127.36 (was Debian's Chromium 156), so sites see the "Google Chrome" brand that most real visitors have, and Widevine DRM is available. Chrome is frozen in a base image pinned by digest, so it only changes in a release that says so; npm dependencies are pinned exactly too. `CHROME_BIN` now defaults to `/usr/bin/google-chrome`. |
| v4 | 2026-11-18 | Sites now see an ordinary desktop browser, so many that refused the headless one open normally. Chromium runs as a normal window on a virtual screen instead of `--headless`: no "HeadlessChrome" in the user agent, a real screen with a taskbar, mouse, scrollbars and WebGL. The driver is now Patchright, which hides automation from pages. Its API is Playwright's, except that `page.evaluate` runs in an isolated world (pass `false` as the 4th argument to reach page variables) and `page.on('console')` doesn't fire. The default screen is 1920×1080 (was 1280×800). `TZ` and `LANG` set the browser's time zone and language. `HEADLESS=1` restores the old mode, and `CHROME_ARGS` adds Chromium flags. Generated scripts should use `patchright-core` instead of `playwright-core`. |
| v3 | 2026-11-17 | The viewer has its own sign-in page instead of the browser's native login prompt; a browser that opens any page without the password lands there, and returns to that page after signing in. New `POST /login`. If the container restarts with a different password, an open viewer goes back to the sign-in page by itself. Agents are unaffected: Bearer, `?token=` and `curl -u` all work as before. |
| v2 | 2026-11-17 | Redesigned viewer. The page now fills the whole window, and the tabs, URL, view mode, connection status and version sit in a small panel floating at the bottom that fades out while the mouse is idle. The viewer uses the system font with a neutral look, follows the OS light/dark setting, and scales the page up to fit large windows. |
| v1 | 2026-11-17 | First versioned release. The running version is shown in the log (`VERSION=v1`), at `GET /version` and in the viewer header, and the docs pin the release tag. The viewer can watch every tab: follow the agent (the default), pin a tab, or see all tabs as a live grid. A viewer that connects sees the current frame immediately, even on a static page. Korean, Japanese and Chinese fonts are bundled. Fixed a hub crash on `GET /?token=…`. |

Images published before v1 (`:0.1.0` and older `:latest`s) are unversioned.
