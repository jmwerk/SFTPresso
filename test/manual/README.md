# Manual test workspaces

Workspaces to open in the Extension Development Host (F5 in this repo).

| Launch config | Workspace | Expected |
| --- | --- | --- |
| Launch Extension: broken sftp.json | `broken-config/` | Parse error reported; Remote Explorer must not show "There is no data provider registered" |
| Launch Extension: valid sftp.json | `valid-config/` | Remote Explorer lists `/home/testuser` on the integration OpenSSH container |

`broken-config/.vscode/sftp.json` is invalid on purpose (missing comma after `username`).

The valid workspace needs the integration OpenSSH container (credentials are the throwaway
test ones from `test/integration/docker-compose.yml`):

```sh
npm run test:integration:up
# ...test...
npm run test:integration:down
```
