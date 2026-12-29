# Changelog

Notes for earlier versions are on the [Releases](https://github.com/gadziunet/stackmoor/releases) page.

## 0.20.0 (2026-12-29)

Logins to private image registries, and a security fix from the review of 26.12.2026 (`docs/security-26-12-2026.md`, item D9).

### Added
- **Settings → Image registries.** Logins for private registries: GitHub Container Registry, Docker Hub, GitLab or your own (e.g. `registry.example.com:5000`), with a username and a token or password. The token is stored encrypted, like DNS keys, and shown only masked. **Check login** asks the registry the same way `docker login` does. A token that can only read is enough (on GitHub: `read:packages`).
- Pulls and starts (`docker compose pull` / `up`, also automatic updates) use these logins through the panel's own Docker config (`data/docker/config.json`, mode `600`, folder `700`), so `compose.yaml` stays as it is. The token never goes on a command line or into a log.
- Update checks read private images with the saved login too, instead of skipping them. This way an app from a private git repo can run from an image built by GitHub Actions.

### Security
- **Notifications don't follow redirects or show the answer.** A webhook or ntfy server that answers with a redirect gets an error ("redirect not followed") instead of being followed, and when it answers with an error only the HTTP status is shown, not the page it sent back. So the notification settings can't be used to read pages on the panel's network. Telegram and Pushover still show their error text (e.g. "chat not found"). Addresses in the local network (ntfy, SMTP, S3/MinIO) keep working.
- **Update checks: the registry's token only over https.** The token address that a registry names in its answer must be https, is not redirected, and its answer may be at most 64 KB. Redirects of the registry itself are followed by the panel only to https addresses (at most 3), and the token is not sent on to another host.

## 0.19.5 (2026-12-28)

A fix for the Domain tab of stacks.

### Fixed
- **Stack → Domain: changing or removing an address works again with Pangolin connected.** When the stack had no public address yet, the "New public address" form below also counted as an address row, so "Save" and ✕ stopped with a script error and nothing changed.

## 0.19.4 (2026-12-27)

Security fixes from the review of 26.12.2026 (`docs/security-26-12-2026.md`, items S3, S4).

### Security
- **Caddy's tunnel port only for Pangolin.** Caddy and Newt now share a separate internal network, `stackmoor-tunnel`. Pangolin's targets for the panel and proxies point at Caddy's name on that network (`stackmoor-caddy-tunnel:8081`), and the tunnel port answers only to that network; anything else gets 403. An app on the shared `stackmoor` network can no longer use the tunnel port to get past Pangolin's login.
- **One login limit per visitor through Pangolin.** On the tunnel port Newt is a trusted proxy, so the visitor's address comes from the `X-Forwarded-For` header that Pangolin sets (read from the right). The panel's login limit now counts each visitor separately instead of everyone together.

### Upgrading
- Nothing to do by hand. On start the panel creates the network, connects the running Caddy and Newt to it without a restart, and changes the existing Pangolin targets of the panel and proxies (once). Only after all of them are moved does the tunnel port stop answering the shared network, so the Pangolin addresses keep working during the change.
- Pangolin addresses of stacks are not changed: Newt still reaches the containers directly.

## 0.19.3 (2026-12-27)

Security fixes from the review of 26.12.2026 (`docs/security-26-12-2026.md`, items D5, D6, D7).

### Security
- **Proxies can't point at Caddy or Stackmoor.** `localhost`, `127.x`, `0.0.0.0`, link-local addresses (`169.254.x`, `fe80::`), `::1` and the names `stackmoor` / `stackmoor-…` are refused as a proxy's address, so a proxy can't publish Caddy's admin API or a cloud server's metadata service. `host.docker.internal` and LAN addresses work as before. Existing proxies are not changed.
- **Pangolin only over https.** The Pangolin address and the Integration API address must start with `https://`, so the API key and the tunnel's secret never travel unencrypted. The saved settings keep working; the check runs when they are saved.
- **Values from Pangolin's API are checked.** The site and Newt IDs, Newt's secret and resource IDs must have the expected format before they go into Newt's `.env` file or a request, and an unusual address from Pangolin is replaced with the one that was asked for before it goes into Caddy's config.

## 0.19.2 (2026-12-27)

Security fixes from the review of 26.12.2026 (`docs/security-26-12-2026.md`, items S1, S2, S5, D1, D2, D4, D10).

### Security
- **Reserved stack names.** `stackmoor` and names starting with `stackmoor-` (the panel, Caddy, Newt and VPN tunnels) can no longer be used for stacks, so a stack can't stop or remove Stackmoor's own containers. An existing folder with such a name is no longer listed as a stack.
- **No following of planted links.** Files in a stack folder are written through a random temporary file created exclusively, so a symlink placed there by a container is never followed. `compose.yaml` and `.env` may be links only to files inside the stack folder, and data folders are created only inside it.
- **Database only for root.** The data folder is now `700` and `panel.db` `600` (also set by `install.sh`). Sessions are stored as a SHA-256 hash, not the cookie value itself. **After the update everyone has to sign in once more.**
- **A broken cookie** (e.g. set by an app on a sibling subdomain) no longer makes every request fail.
- **E-mail sender:** a line break in the "From" field is refused, so no extra header lines can be added.
- **Attempt limits** also on changing the password and in the restore steps of the setup wizard.

### Fixes
- Update checks: a registry that refuses `HEAD` now gets the `GET` with the login token, so it no longer always shows "unknown".

## 0.19.1 (2026-12-26)

### Pangolin
- After adding or removing a public address in the **Domain** tab, the **Open app** button and the **Addresses** card update right away, without opening the stack again.

## 0.19.0 (2026-12-26)

### Pangolin
- **"Open app" through Pangolin.** When the panel is opened through its Pangolin address, the **Open app** button opens the app's Pangolin address instead of the local one, which would not work from outside.
- If the app has no Pangolin address, the button shows a message that the app is not connected to Pangolin, with a hint to add a public address in the **Domain** tab or open the app from the local network.
- Opened from the local network, the button works as before.
- **Addresses card.** Under the local addresses there is now a grey **Pangolin** label with the app's public address(es) below it.

## 0.18.0 (2026-12-26)

### Pangolin
- **Public addresses for proxies.** A proxy (a server or device outside Stackmoor, such as Proxmox or a router) can now get a public address through Pangolin, also one that already works. Open the proxy → **Public address (Pangolin)**. The local address stays as it is; the public one is extra.
- **Public address for the panel.** In **Network → Pangolin** the panel itself can get one public address. Pangolin's login is always on in front of it and cannot be turned off; after it comes the panel's own login.
- Both go Pangolin → Newt → Caddy, on a new internal Caddy port (8081, not published). The proxy's settings (https to the device, self-signed certificate, Host header) and the panel lock apply to them too.
- Deleting a proxy removes its public addresses as well.
- The list of public addresses shows what each one is for: a stack, a proxy or the panel.

### Upgrading
- The panel address needs the local domain set up (Domains).

## 0.17.0 (2026-12-26)

### Pangolin
- **The Member role is added by itself.** A new public address gets the *Member* role in Pangolin (*Authentication*), next to *Admin*, so users of your organization with that role can log in without adding the role by hand.
- The API key needs two more permissions for this: **List Roles** and **Set Allowed Resource Roles**. Without them the address is still created, only with the *Admin* role.

### Upgrading
- In Pangolin, tick **List Roles** and **Set Allowed Resource Roles** for the API key Stackmoor uses.
- Addresses added earlier keep their roles; add *Member* to them by hand if you need it.

## 0.16.0 (2026-12-25)

### Resources
- **New page: Resources.** CPU, memory and free disk space of the server, refreshed every few seconds. The numbers turn orange from 75% and red from 90%.
- **How much each app uses.** A table with CPU, memory, data and image size of every stack; click a column to sort by it. Containers outside the stacks have their own row.
- Data is the stack's folder, its Docker volumes and files written inside its containers. Folders mounted from outside the stack (e.g. a media library) are not counted.
- Sizes are counted in the background when you open the page (at most every 6 hours) or with *Count again*.
- **Free up space.** A button that first shows what can be removed and how much space it takes, then removes only what you tick:
  - old image versions left after updates (images with a name, e.g. of a stopped stack, stay),
  - Docker's build cache,
  - old temporary files of the server: `/tmp` not used for 10 days, `/var/tmp` for 30 days; folders used by containers are skipped. Not available on Unraid,
  - the trash (deleted stacks and folders from before a restore) – older than 30 days, 7 days or everything. Never ticked by default and confirmed separately, because it holds data.
- Data of your stacks and Docker volumes are never touched. Nothing is removed while a backup or an update is running.

### Upgrading
- Nothing to do.

## 0.15.1 (2026-12-25)

### Node 26
- The Docker image now runs on **Node 26 (LTS)** instead of Node 22. Node 26 is supported until April 2029, Node 22 only until April 2027.

### Upgrading
- Nothing to do when you use the Docker image.
- Running from source still works with Node 22 or newer.

## 0.15.0 (2026-12-24)

### Dashboard
- **Stacks and proxies use the whole window.** The cards fill the full width on large screens instead of stopping at 1280 px. Phones look as before.

### Libraries
- Express 4 → 5.3
- better-sqlite3 11 → 13.2
- yaml 2.9.1

### Upgrading
- Nothing to do when you use the Docker image.
- Running from source now needs Node 22 or newer (previously 20).
