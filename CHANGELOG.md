# Changelog

Notes for earlier versions are on the [Releases](https://github.com/gadziunet/stackmoor/releases) page.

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
