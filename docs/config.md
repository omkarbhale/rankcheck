# rankcheck configuration reference

File: `%LOCALAPPDATA%\rankcheck\config.toml` ([TOML](https://toml.io/)). It is created with these defaults, each with its comment, on first run. The Settings screen edits the same values. Saving regenerates the file, with its comments, from the schema (WP1). A missing key takes its default and an unknown key is reported. A run copies its effective settings into `run.json`. Settings marked **live** can be changed during a run and apply from the next search. Each change is written to the journal.

Paths may use `%LOCALAPPDATA%`, `%USERPROFILE%` and other `%VAR%` environment references.

## Complete default file

```toml
[google]
domain = "www.google.com"   # the Google host the friend uses, e.g. "www.google.co.in"
hl = "en"                   # interface language (hl=)
gl = ""                     # country (gl=); "" = do not send
extra_params = {}           # more query parameters, e.g. { pws = "0" }

[input]
sheet = ""                  # "" = choose in the UI (first sheet preselected)
header_row = 1
keyword_column = ""         # header text or column letter; "" = auto-detect
url_column = ""
ranking_column = ""
skip_rows_with_ranking = false

[output]
dir = "%USERPROFILE%\\Documents\\rankcheck"
column_prefix = "RC "
added_columns = ["status", "page", "position", "result_url", "result_title", "checked_at", "screenshot", "rank_source", "notes"]
not_found_value = ">20"
failed_value = ""           # "" = leave the ranking cell untouched for FAILED/SKIPPED rows
save_every_rows = 10
save_every_s = 60

[match]
mode = "host"               # "host" | "host-exact" | "extension-text"

[extension]
path = ""                   # "" = %LOCALAPPDATA%\rankcheck\extensions\google-rank-checker
store_id = "ehgbmeaekkaeajmapeefcolejlaamdip"
required = true
seed_site_list = true
wait_ms = 3000
extra_paths = []

[serp]
result_selector = 'div[jscontroller="SC7lYd"]'
start_param = "start"
next_link_selector = "#pnnext"
settle_ms = 4000
nav_timeout_ms = 30000
layout_guard_min_titles = 3

[chrome]
path = ""                   # "" = auto-detect the installed Chrome
profile_dir = ""            # "" = %LOCALAPPDATA%\rankcheck\worker-profile
headless = true
window_width = 1366
window_height = 900
fix_user_agent = true
disable_preloading = true
extra_args = []

[pacing]
min_gap_s = 12
max_gap_s = 30
page2_min_gap_s = 4
page2_max_gap_s = 10
break_every_min = 40
break_every_max = 80
break_min_s = 120
break_max_s = 360
max_searches_per_session = 0  # 0 = no cap
active_hours = ""             # e.g. "08:30-18:30"; "" = any time

[concurrency]
tabs = 1

[captcha]
solve_timeout_s = 900
cooldown_min_s = 60
cooldown_max_s = 180
backoff_factor = 1.5
backoff_searches = 30
storm_count = 2
storm_within_searches = 15
storm_per_hour = 3
storm_cooldown_min = 60
hard_block_cooldown_min = 360

[canary]
keyword = ""                # "" = canary off (strongly recommended: the brand name)
domain = ""                 # "" = the sheet's most common domain
max_rank = 3
every_rows = 100
misses_to_stop = 2
found_rate_watch = true

[screenshot]
pages = "decisive"          # "decisive" | "all" | "none"
format = "jpeg"             # "jpeg" | "png"
quality = 70
full_page = true
highlight = true
banner = true

[retry]
max_attempts = 2
auto_retry_at_end = true

[ui]
port = 0                    # 0 = random free port on 127.0.0.1
open_window = true
sound = true
desktop_notifications = true

[log]
level = "info"              # "debug" | "info" | "warn"
```

## Every setting

### `[google]`

| Key | Type | Default | Meaning and reason |
|---|---|---|---|
| `domain` | string | `www.google.com` | Host searched. Ranks differ by Google domain, so use the one the friend checks by hand today. |
| `hl` | string | `en` | Interface language. It affects layout text, which matters for detection, and slightly affects results. |
| `gl` | string | `""` | Country bias. Leave empty to behave like the friend's browser, which gets a location from the IP. Set it to pin a country. |
| `extra_params` | table | `{}` | Extra query parameters added to page 1 URLs. Use sparingly: unusual parameters look unusual. |

### `[input]`

| Key | Type | Default | Meaning and reason |
|---|---|---|---|
| `sheet` | string | `""` | Sheet to process. Empty means ask in the UI. |
| `header_row` | integer ≥ 1 | `1` | Row holding the column headers. Data starts on the next row. |
| `keyword_column`, `url_column`, `ranking_column` | string | `""` | Header text (case-insensitive) or a column letter. Empty means auto-detect from header names: keyword/query/search term, url/link/page/website, rank/ranking/position. The UI always shows the mapping for confirmation. |
| `skip_rows_with_ranking` | bool | `false` | Skip rows whose ranking cell is already filled in the input. Useful to finish a sheet that was partly done by hand. |

### `[output]`

| Key | Type | Default | Meaning and reason |
|---|---|---|---|
| `dir` | path | `%USERPROFILE%\Documents\rankcheck` | Where run folders are created. |
| `column_prefix` | string | `RC ` | Prefix of the added column headers, so they are easy to tell apart and delete. |
| `added_columns` | list | all nine | Which added columns to write, and in what order. Values are `status`, `page`, `position`, `result_url`, `result_title`, `checked_at`, `screenshot`, `rank_source`, `notes`. |
| `not_found_value` | string | `>20` | Text written in the ranking column when the domain is not on pages 1 or 2. Set it to the friend's convention, for example `NA` or `Not in top 20`. |
| `failed_value` | string | `""` | Text for FAILED and SKIPPED rows. Empty leaves the cell untouched, so nobody mistakes a failure for a rank. |
| `save_every_rows` | integer ≥ 1 | `10` | Rewrite the filled workbook after this many finished rows. |
| `save_every_s` | integer ≥ 10 | `60` | ...or after this many seconds, whichever comes first. The journal always has every row regardless. |

### `[match]`

| Key | Type | Default | Meaning and reason |
|---|---|---|---|
| `mode` | enum | `host` | `host`: the result's displayed host equals the row's domain or is a subdomain of it, ignoring `www.`. `host-exact`: equal hosts only, ignoring `www.`. `extension-text`: the extension's own rule, where the domain appears anywhere in the result's text, including snippets. The default follows the brief ("only the domain needs to match") without the extension's look-alike false positives. Disagreements with the extension's highlight are noted on the row in every mode. |

### `[extension]`

| Key | Type | Default | Meaning and reason |
|---|---|---|---|
| `path` | path | `""` | Unpacked extension folder. Empty means the copy that setup made. |
| `store_id` | string | `ehgbmeaekkaeajmapeefcolejlaamdip` | Web Store ID, used to find the extension in the friend's Chrome profiles and to download it. ("Google rank checker" 0.8.1; see [evidence](evidence/rank-extension.md).) |
| `required` | bool | `true` | Refuse to run unless the extension is numbering results. Numbers in every screenshot are a hard requirement. If `false`, the built-in counter is used and draws its own labelled numbers. |
| `seed_site_list` | bool | `true` | Write the row's domain into the extension's site list. Without a configured site the extension draws no numbers. |
| `wait_ms` | integer | `3000` | How long to wait for the extension's numbers after the page settles. |
| `extra_paths` | list of paths | `[]` | Further unpacked extensions to load, for example Buster if the owner decides to try it (not recommended; see the design's prior art). |

### `[serp]`

| Key | Type | Default | Meaning and reason |
|---|---|---|---|
| `result_selector` | CSS | `div[jscontroller="SC7lYd"]` | What counts as a numbered result. It mirrors the extension and is configurable so a Google markup change can be followed without a release. |
| `start_param` | string | `start` | Offset parameter used for numbering: the number is offset + position. |
| `next_link_selector` | CSS | `#pnnext` | Google's Next link, used to reach page 2. |
| `settle_ms` | integer | `4000` | Maximum wait for network quiet after `load`. |
| `nav_timeout_ms` | integer | `30000` | Navigation timeout. A timeout counts as an error for the row. |
| `layout_guard_min_titles` | integer | `3` | If at least this many result titles are present but none match `result_selector`, treat it as a layout change: fail the row and pause the run. |

### `[chrome]`

| Key | Type | Default | Meaning and reason |
|---|---|---|---|
| `path` | path | `""` | Chrome executable. Empty means auto-detect the installed Chrome (see the design). Set it to a Chrome for Testing `chrome.exe` only as a fallback. |
| `profile_dir` | path | `""` | Dedicated worker profile. Empty means `%LOCALAPPDATA%\rankcheck\worker-profile`. Never point it at the friend's own Chrome profile; Chrome 136+ refuses that anyway. |
| `headless` | bool | `true` | `false` shows the worker window. That is for debugging only, and it is a second window. |
| `window_width`, `window_height` | integer | `1366`, `900` | Viewport of the worker tabs. A common laptop size, which also sets the screenshot width. |
| `fix_user_agent` | bool | `true` | Replace `HeadlessChrome` with `Chrome` in the user agent (header and `navigator.userAgent`), and launch without `--enable-automation` and with `--disable-blink-features=AutomationControlled`. |
| `disable_preloading` | bool | `true` | Set the profile's "Preload pages" to off, so Chrome never prefetches results. |
| `extra_args` | list | `[]` | Extra Chrome switches, for troubleshooting. |

### `[pacing]` (live)

| Key | Type | Default | Meaning and reason |
|---|---|---|---|
| `min_gap_s`, `max_gap_s` | number | `12`, `30` | Uniform random gap between any two results-page loads (page 1 of the next keyword), shared by all tabs. Together with breaks this gives about 8 to 10 hours for 800 keywords. Lower it only if the metrics show captchas are rare. |
| `page2_min_gap_s`, `page2_max_gap_s` | number | `4`, `10` | Gap between page 1 and page 2 of the same keyword, like a person reading and clicking Next. |
| `break_every_min`, `break_every_max` | integer | `40`, `80` | A break is taken after a random number of page loads in this range. |
| `break_min_s`, `break_max_s` | number | `120`, `360` | Break length range. |
| `max_searches_per_session` | integer | `0` | Stop the session after this many page loads. 0 means no cap. The next session resumes the run. |
| `active_hours` | string | `""` | Run only inside this local time window, for example `08:30-18:30`. Outside it the run waits. Empty means any time. |

### `[concurrency]` (live)

| Key | Type | Default | Meaning and reason |
|---|---|---|---|
| `tabs` | integer 1 to 4 | `1` | Results pages handled in parallel, all in one browser and profile, under the shared gap. Raising it overlaps loading and screenshots. It does not raise the request rate unless the gaps are lowered too. |

### `[captcha]` (live)

| Key | Type | Default | Meaning and reason |
|---|---|---|---|
| `solve_timeout_s` | integer | `900` | After this, an unsolved captcha re-notifies and the run stays paused. Nothing continues behind the person's back. |
| `cooldown_min_s`, `cooldown_max_s` | number | `60`, `180` | Pause after a solved captcha, before the next search. |
| `backoff_factor` | number ≥ 1 | `1.5` | Multiplier on all gaps after a captcha... |
| `backoff_searches` | integer | `30` | ...for this many following page loads. |
| `storm_count`, `storm_within_searches` | integer | `2`, `15` | A storm is this many captchas within this many page loads... |
| `storm_per_hour` | integer | `3` | ...or this many captchas within 60 minutes. A storm stops the run. |
| `storm_cooldown_min` | integer | `60` | After a storm, resuming is refused for this long. |
| `hard_block_cooldown_min` | integer | `360` | After a hard block (a `/sorry/` page with no captcha, or HTTP 429), resuming is refused for this long. |

### `[canary]`

| Key | Type | Default | Meaning and reason |
|---|---|---|---|
| `keyword` | string | `""` | A search where the domain should always rank near the top (usually the brand). It detects silent filtering of the domain on this network. Empty turns it off. Setup recommends one. |
| `domain` | string | `""` | Domain expected for the canary. Empty means the sheet's most common domain. |
| `max_rank` | integer | `3` | The canary passes if the domain is at this rank or better. |
| `every_rows` | integer | `100` | Run the canary at session start and every this many rows. Each canary is one extra page load under normal pacing. |
| `misses_to_stop` | integer | `2` | This many consecutive canary misses stop the run with a "possible filtering" message. |
| `found_rate_watch` | bool | `true` | Warn, without stopping, when the found rate over the last 50 rows is under half that of the previous run of the same sheet. |

### `[screenshot]`

| Key | Type | Default | Meaning and reason |
|---|---|---|---|
| `pages` | enum | `decisive` | `decisive` saves the page where found, or both pages when not found. `all` saves every loaded page. `none` saves nothing. |
| `format` | enum | `jpeg` | `jpeg` or `png`. PNG is about 3 to 5 times larger. |
| `quality` | integer 1 to 100 | `70` | JPEG quality. Measured at about 250 to 300 KB per full page. |
| `full_page` | bool | `true` | Capture the whole page, not just the viewport. |
| `highlight` | bool | `true` | Outline the matched result. |
| `banner` | bool | `true` | Pin a proof strip (row, keyword, Google domain and parameters, time, page, result) to the top of the image. |

### `[retry]`

| Key | Type | Default | Meaning and reason |
|---|---|---|---|
| `max_attempts` | integer ≥ 1 | `2` | Maximum attempts for a row before it stays FAILED. |
| `auto_retry_at_end` | bool | `true` | Retry FAILED rows once more after the queue is empty, if attempts remain. Rows failed by a storm or hard block are not retried automatically. |

### `[ui]`

| Key | Type | Default | Meaning and reason |
|---|---|---|---|
| `port` | integer | `0` | Local port. 0 picks a free one. The server always binds to 127.0.0.1. |
| `open_window` | bool | `true` | Open the app window on start. `false` lets you open the printed URL yourself. |
| `sound` | bool | `true` | Play a sound when attention is needed. |
| `desktop_notifications` | bool | `true` | Show a Windows notification when attention is needed. |

### `[log]`

| Key | Type | Default | Meaning and reason |
|---|---|---|---|
| `level` | enum | `info` | Log detail in `rankcheck.log` and the console. |
