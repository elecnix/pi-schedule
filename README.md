# pi-schedule

A pi session runs a turn and goes idle. Nothing in it can arrange for the session to be woken at a later time, so a reminder has to be checked by hand. pi-schedule adds a clock: three tools, one timer, and a small JSON file.

## Install

```bash
pi install git:github.com/elecnix/pi-schedule
```

## Tools

### `schedule_add`

Schedule a notification for this session. `when` accepts a delay or a local time.

```text
schedule_add(text="Take the bread out", when="in 30m")
schedule_add(text="Check the nightly build", when="2026-12-01 09:30")
schedule_add(text="Walk the dog", when="21:05")
```

A delay takes seconds, minutes, hours, days or weeks, and compound delays such as `in 1h30m` are read as one span. A local time takes `HH:MM`, a 12-hour clock (`9:05pm`), `YYYY-MM-DD HH:MM`, or an ISO timestamp. A clock time that has already passed today means tomorrow. An absolute time in the past is rejected with the accepted forms.

### `schedule_list`

List every job with its id, due time, and state.

```text
schedule_list()
```

```text
2 scheduled (1 pending):
- 3f9a01bc  pending  2026-12-01 09:30 (in 1d 13h)  Check the nightly build
- 7c2d10aa  fired    2026-11-28 20:30  Take the bread out
```

Fired jobs are kept for seven days, so a job that should have woken the session is still visible after the fact.

### `schedule_remove`

Remove a job by id. Removal cancels the armed timer when that job was the next one due.

```text
schedule_remove(id="3f9a01bc")
```

## The store

Jobs live in `~/.pi/agent/schedules.json`, created with mode `0600`. The file holds one object. Each job carries its id, its due time in epoch milliseconds, its text, and whether it has fired.

```json
{
  "version": 1,
  "jobs": [
    {
      "id": "3f9a01bc",
      "dueAt": 1796117400000,
      "text": "Check the nightly build",
      "fired": false
    }
  ]
}
```

Writes go through a temporary file and a rename, so a reader never sees a partial store. A lock file beside the store lets two pi sessions share it without delivering the same job twice. A store that exists but cannot be parsed is reported at session start instead of being treated as empty, because an empty store would drop every pending job without a word.

## Delivery

When a job comes due, the extension sends a custom message through the same path the fleet's monitor extensions use: `{ deliverAs: "steer", triggerTurn: true }`. A busy session receives it at its next tool-call boundary, and an idle session starts a turn.

One timer is armed for the next job due, and it is re-armed after each delivery. The armed delay is capped at one minute, and every wake reads the clock again. A laptop that slept through a due time delivers the job when it wakes, however late, instead of never. The cap also stops a clock that jumped forward from waiting out the stale interval.

At session start the extension loads the store and delivers every job that came due after the previous clock stopped. Those jobs arrive in one message whose heading says how many notifications were missed, with each text and its due time listed. A job is marked fired only after the message has been handed to pi, so a failed delivery stays pending and is reported by the next session.

## Limits

There is no cron syntax and no repeating job. Schedule the next one when the first arrives.

There is no daemon. The clock runs in the pi process, and a session that has ended cannot be woken. A job that came due after the session ended is delivered when the next session starts.

The store is shared by every pi session on the machine, so a job scheduled in one session can be delivered in another. The first session to claim it delivers it once.

## Development

```bash
npm install
npm test
npm run typecheck
```

The tests inject a clock and advance it by hand, so the suite finishes in under a second and never sleeps. `PI_SCHEDULE_STORE` points the extension at another store file, which the tests use to stay off the real one.
