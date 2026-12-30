# Containerized browser bootstrap

An operator sets up a single service and issues one agent token for each
browser. If a service already exists, skip setup. The agent only needs the
base URL, an agent token via a secret store, and curl.

## Operator setup

The default mode requires Linux amd64 with unprivileged user namespaces and a
compatible seccomp profile. For environments that prohibit unshare, review
the [Landlock option and its reduced isolation](./README.md#kubernetes)
with the operator. It disables Chrome's own sandbox. The image includes
the seccomp profile for the default mode. On Docker, use a fresh
directory and a writable named volume. Keep the credentials in the operator's
environment. Use a secret manager to retain them.

~~~bash
IMAGE=unknownpgr/containerized-browser:v13
docker pull "$IMAGE"
docker run --rm "$IMAGE" cat /app/src/lib/chrome-seccomp.json > chrome-seccomp.json
export AUTH_PASSWORD="$(openssl rand -hex 24)"
export MANAGEMENT_KEY="$(openssl rand -hex 32)"
docker run -d --name cb --init --read-only --tmpfs /tmp:size=1g \
  --cap-drop ALL --security-opt no-new-privileges \
  --security-opt seccomp=./chrome-seccomp.json --memory=5g --cpus=4 --pids-limit=1024 \
  -v cb-state:/state -p 127.0.0.1:8080:8080 \
  -e AUTH_PASSWORD -e MANAGEMENT_KEY "$IMAGE"
~~~

The dashboard password is required. Omit MANAGEMENT_KEY to disable management
by API key. The service never prints either credential. For Kubernetes, see
the [deployment requirements](./README.md#kubernetes).

Open http://127.0.0.1:8080/ and sign in with the dashboard password. Create
an agent token, name the browser, and only enable page JavaScript if needed.
The token is shown once. Leave page JavaScript disabled if the agent will
request input. Use **View** to watch that browser or **Review input** to
fill a requested field without sending the value through chat. **Revoke**
disconnects it and erases its profile and history.

## Agent handoff

Give the agent CB_URL and CB_TOKEN through the local credential mechanism.
The agent should retrieve the manual from the running service:

~~~bash
curl -fsS "$CB_URL/guide"
~~~

Use the agent token exclusively for the browser API. Do not read container
logs for passwords, share management credentials, or deploy another instance
when the operator has provided an existing URL.
