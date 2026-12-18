# pi-pins

A per-session pin board for [pi](https://pi.dev). Keep the things you'll need again (DB ids, test accounts,
URLs, curl commands, SQL) in a side panel, instead of scrolling back or asking the agent again.

```
 …chat…                                         │ 📌 Pins 3
                                                │ alt+p board · /pin
                                                │
                                                │ #1 blocked spot test accounts ●
                                                │  1234567, 7654321, 5550001
                                                │
                                                │ #2 status check ●
                                                │  curl -s localhost:8000/api/v1/…
                                                │
                                                │ #3 trade ids ◆
                                                │  TR-99812, TR-99813
```

## Install

```bash
pi install git:github.com/snowu/pi-pins@v0.1.0
```

Then `/reload` (or restart pi). Remove with `pi remove git:github.com/snowu/pi-pins`.

## Usage

| | |
|---|---|
| `/pin <text>` | Pin text. `/pin label: value` sets a label. |
| `/pin` or `alt+shift+p` | Pick values from the last assistant reply (code blocks, inline code, UUIDs, URLs, `TR-123`-style ids, long numbers). `space` toggles, `a` selects all, `enter` pins. |
| `/pins` or `alt+p` | Pin board: `enter` inserts into the editor, `c` copies, `d` deletes, `a` picks from the last reply, `h` shows/hides the panel. |
| `/pins clear` | Remove all pins in this session. |
| `F3` or `/pins-panel` | Show/hide the side panel. |
| Drag the panel's left border | Resize. The width is remembered in `~/.pi/agent/pins-panel.json`. |
| Mouse wheel over the panel | Scrolls the pins only. |

The agent also pins things on its own through a `pin` tool: values you are likely to reuse later (ids, accounts,
URLs, test commands). It groups related values, skips secrets and one-off values, and doesn't mention pinning in its
replies. `◆` marks agent pins, `●` marks yours. Say "use pin 3" and it looks the pin up with `pin(list)`.

## How it behaves

- **Per session.** Pins are stored in the session file, so they survive `/resume`. They follow the branch you are
  on: after `/tree` or a fork you see the pins that existed at that point.
- **Not memory.** Your own pins never reach the model's context. Agent pins cost one small tool call each.
- **Narrow terminals.** The panel shrinks toward 20 columns (the chat keeps at least 60) and hides itself below
  80 columns.
- **Regular mode.** With `tuiMode: "regular"` there is no layout to dock into, so a compact list of the newest pins is
  shown above the editor instead.

## Caveat: internal API

pi has no public side-panel API. In fullscreen mode the extension wraps pi's layout root (a private field of the
pi-tui fullscreen renderer) in a two-column layout, and puts the original back on reload, session switch and quit.
A pi update can break this. The worst case is that the panel doesn't appear; pinning, the board and the agent tool
don't depend on it.

Tested with pi 1.10.0.
