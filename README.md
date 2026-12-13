# pi-zai-reset

Use your Z.ai (GLM Coding Plan) quota resets from Pi instead of opening the ZCode app.

Pi watches Z.ai responses for quota-exhaustion errors. When the quota runs out, it asks
before spending a reset, so a reset is never lost by accident.

## Install

Install directly from GitHub — no clone required:

```bash
pi install git:github.com/cristian055/pi-zai-reset   # add to your Pi configuration
pi -e git:github.com/cristian055/pi-zai-reset        # or try it once without installing
```

After installing in an active Pi session, run `/reload` (or restart Pi) to pick up the
commands. Pi keeps the git package fetched and up to date on later starts and reloads.

Runs on the Node version Pi itself runs on. The package has no runtime dependencies.

### From a local checkout (development only)

Only needed when you work on the source. Point Pi at the directory instead of the
GitHub source:

```bash
pi install ./pi-zai-reset         # add to your Pi configuration
pi install /path/to/pi-zai-reset  # same, with an absolute path
pi -e ./pi-zai-reset              # try it once without installing
```

A local package is loaded from the resolved path without copying, so edits are picked up
after `/reload`.

## Commands

| Command        | What it does                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------ |
| `/zai-login`   | One-time browser login (ZCode CLI OAuth). Prints the authorize URL, opens the browser, stores it. |
| `/zai-status`  | Shows the logged-in user and the available resets per type with the earliest expiration.          |
| `/zai-reset`   | Manual reset: pick a type, confirm, done. It never resumes a task by itself.                      |
| `/zai-logout`  | Deletes the stored session.                                                                       |

The login runs in the background, so the Pi UI stays usable while the browser flow polls.

## Automatic prompt

1. Pi detects quota exhaustion on a `zai` / `zai-coding-cn` model, or on any model id
   that starts with `glm`: business codes `1308`, `1309`, `1310`,
   `1311`, `1313`–`1321`, `1005`, or messages such as `insufficient_quota` /
   `quota exceeded`.
2. When the run settles, Pi asks which reset to use, showing the count and earliest
   expiration per type, plus a "Not now" entry.
3. Only an explicit selection calls `/use`. After a successful reset Pi resumes the
   interrupted task.
4. Retryable rate limits (`1302`, `1305`) and bare HTTP 429 responses never prompt.

Guards: at most one prompt per settled run; a run you abort never prompts; after a
decline Pi stays silent until your next turn; after a reset, new quota signals are
ignored for two minutes so a slow server refresh cannot re-prompt immediately.

## Security

- Session tokens live only in `~/.pi/agent/zai-reset/session.json`, inside a `0700`
  directory, written atomically with `0600`. Override the path with
  `ZAI_RESET_SESSION_FILE`.
- Tokens are sent only to `zcode.z.ai` (reset API; `ZCODE_BASE_URL` changes the origin)
  and `api.z.ai` (business-token exchange during login). `ZCODE_BASE_URL` must be
  `https:`; plain HTTP is accepted only for `localhost`, `127.0.0.1` and `::1`.
- Tokens never appear in logs, notifications or error messages; failures report stable
  codes only.
- Pi never reads or decrypts ZCode's own credential store (`~/.zcode`).
- This is an unofficial use of ZCode's backend API. It can change or stop working at any
  time and may not match Z.ai's terms of service.

## Troubleshooting

Messages Pi can show, and what they mean:

- `Z.ai session is missing or expired. Run /zai-login again.` — log in again.
- `Z.ai login failed or expired. Run /zai-login again.` — restart the browser flow.
- `Z.ai request failed (coding_plan_reset_api_error:<code>).` — the server rejected the
  request; the code names the failure and no token is included.
- `No Z.ai quota resets are available right now.` — nothing was granted; check
  `/zai-status` later.
- `Z.ai quota is exhausted but no reset is ready. Run /zai-login, then /zai-reset.` —
  the session or the reset availability is missing.
