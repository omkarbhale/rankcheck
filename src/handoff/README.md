# src/handoff

Owned by WP8 in [docs/work-packages.md](../../docs/work-packages.md). WP8 also owns `ui/handoff-view.js`.

## Server side

`createHandoffBridge({ maxWidth?, maxHeight?, onError? })` (`bridge.ts`) returns the `HandoffBridge` of [docs/interfaces.md](../../docs/interfaces.md). The frame size defaults to 1366×900.

- `start(tab, channel)` brings the tab to the front and streams it. `stop()` ends the stream.
- At most two frames wait for the view's `ack`. Chrome is acknowledged only after that.
- Input is sent to Chrome one command at a time, so text typed after a click reaches the field that was clicked.
- `reload` works on `/sorry/` and consent pages only. `open-visible` and the `ended` message belong to the engine.

## View

`mountHandoffView(canvas, channel)` (`ui/handoff-view.js`) returns the unmount function. For the page that hosts it:

- Mount it when the attention panel opens. It asks for the newest frame, so frames sent earlier are not lost.
- It adds a `.handoff-state` element after the canvas (Connecting…, Live, Ended) and sets `data-handoff-state` on the canvas.
- Size the canvas freely: the picture keeps its aspect ratio. Give `canvas:focus` a visible outline.
- Input is forwarded only while the canvas has focus. Tab goes to the remote page, and Ctrl+M leaves the canvas.
- The "Reload captcha", "Stop run" and "Open in a visible window" buttons are the host page's.

## Manual check

    RANKCHECK_TEST_CHROME=<path to Chrome> node src/handoff/harness.ts

Open the printed address, solve the fake captcha in the live view, and the harness reports it and exits. `testing.ts` holds its page and the stand-in tab; the application uses neither.
