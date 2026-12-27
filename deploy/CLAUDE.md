# deploy

`install-server-pi.sh` and `install-gate-pi.sh` are one-shot `curl | bash` installers for real Raspberry Pis, never run from this working directory. Users get them from the latest GitHub release, where the release job pins `RELEASE` to the tag, so script and code match; the raw master copy is for development. They hardcode assumptions about the codebase that **no build or test checks**; update them by hand whenever the corresponding thing changes:

- **`install-server-pi.sh`** assumes `docker-compose.yml` exists and `docker compose up -d --build` works; prints port 57430.
- **`docker-compose.yml`** runs rally-server on `network_mode: host` so its mDNS advertisement reaches the LAN (a bridged container can't multicast). It therefore publishes no ports and reaches Postgres over `127.0.0.1`, and Postgres is published on `127.0.0.1:5432` — **that address prefix is the entire protection**. Don't "tidy" it into `5432:5432`, and don't move rally-server back to bridge networking without re-checking discovery.
- **`install-gate-pi.sh`** assumes:
  - workspace names `@rally-gate/shared`/`gate` (must match their `package.json`; `npm ci` installs only those, so a new workspace the gate depends on goes on that line), Node 24.x, and build output at `apps/gate/dist/agent/main.js`, `dist/agent/beep-cli.js` and `dist/gate-config/main.js`;
  - both units run as the system user `rally-gate`, so everything they read (`/opt/rally-gate`) must be readable to others and everything they write lies in `/etc/rally-gate` or a `RuntimeDirectory=`; a new device or log they need is a group in the installer's list, a new root command a line in its sudoers block;
  - OpenStint is one pinned, checksummed package (`OPENSTINT_VERSION`, `docs/decoder-adapters.md`);
  - env vars `GATE_ID`/`MQTT_HOST`/`MQTT_PORT`/`HOTSPOT_PASSWORD` as in `FIELDS` (`apps/gate/src/fields.ts`, default port 57431), and `EXIT_CONFIG_INVALID` (3) for `RestartPreventExitStatus=`.
- It defaults `MQTT_HOST` to `rally-server.local`, the name `DiscoveryService` advertises, so it asks for no address. That needs `avahi-daemon`/`libnss-mdns` on the gate (installed explicitly) and a server not in a bridged container — Docker Desktop's "host" network is a VM, so there a gate still needs a typed IP. An explicit `MQTT_HOST` always wins.
- It configures chrony with a file in `/etc/chrony/conf.d/`, relying on Debian's `chrony.conf` including that directory and keeping `makestep 1 3` — the gate clock policy in `docs/decoder-adapters.md`, so don't consolidate it into a full `chrony.conf`. It comments out Debian's `pool`/DHCP sources, so rally-server's SNTP on 57432/udp is a gate's only time source.
- Both installers write the same `/etc/sysctl.d/60-rally-gate.conf` with `net.ipv4.ip_local_reserved_ports = 57430-57432,57439`, because the ports are in Linux's ephemeral range. Always the full list of field ports: the key is one value, so a server and a gate on one Pi would otherwise drop each other's. A new field port goes on both lines.
- **Never close a gate gap with a new install prompt** — see "Zero-config gates" in `docs/development-roadmap.md`.

Timing sync is the one thing here with no automated check at all: `npm test` can't see it and CI can't boot a second host.
