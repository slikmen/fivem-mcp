# How the tool reaches the game

The runner is a Node.js program on the same Windows machine as the FiveM client. The game itself is unmodified. It uses five separate connections, so one can fail while the others work.

| Connection | Used for | Tools | When it fails, check |
| --- | --- | --- | --- |
| Windows input and window capture | Keys, mouse, screenshots | `press_key`, `click`, `screenshot` | FiveM runs in the logged-in, unlocked desktop session; `window_status` finds the window |
| RCON (UDP, game port) | Server commands; also carries every `bridge` call | `server_command`, `bridge` | `rcon_password` in `server.cfg` equals `FIVEM_RCON_PASSWORD`; the address is the game port |
| `mcpb` resource on the test server | Teleport, natives, exports, resource state | `bridge` | `ensure mcpb`, `setr mcpb_enabled true`, and `mcpb_token` equals `FIVEM_MCPB_TOKEN` |
| NUI devtools (port 13172 on the client) | Reading and clicking menus | `nui_read`, `nui_click` | The client is running and the resource has a `ui_page` |
| MySQL | Test data and stored results | `db_query`, `db_execute` | `FIVEM_DB_URL`; `FIVEM_DB_WRITE=true` for writes |

Logs are read separately: the client's F8 console over devcon (port 29200, FiveM Legacy), the server console from the file in `FIVEM_SERVER_LOG`.

The path of a client action, such as a teleport: runner → RCON → `mcpb` on the server → `mcpb` on the player's client → back over RCON. A timeout there while `bridge` with `target: server`, `op: ping` works means the client half is not answering: the player is still loading, or `mcpb` was restarted.

To assert something inside a feature, the feature needs a server export; `bridge call_export` calls it. In a .NET resource that is `Exports.Add("name", new Func<...>(...))`.
