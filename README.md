# pi-schedule

A pi session runs a turn and goes idle. Nothing in it can arrange for the session to be woken at a later time, so a reminder has to be checked by hand. pi-schedule adds a clock: three tools, one timer, and one small JSON file per session.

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

The job belongs to the session that scheduled it. Another session sharing the store does not deliver it.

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

Fired jobs are kept for seven days after they are delivered, not after their due time, so a job that fires days late is still visible afterwards.

### `schedule_remove`

Remove a job by id. Removal cancels the armed timer when that job was the next one due.

```text
schedule_remove(id="3f9a01bc")
```

## The store

Each session has a store of its own: `~/.pi/agent/schedules/<session-id>.json`, created with mode `0600`. One file per session is what stops a pi process started before ownership shipped from reading, delivering or rewriting the clock of a session it does not belong to. `PI_SCHEDULE_STORE` points the extension at one file instead, for a test or for sessions that share a clock on purpose.

Each job carries its id, its due time in epoch milliseconds, its text, whether it has fired, and the session that scheduled it. A fired job also records when it was delivered and which session delivered it.

```json
{
  "version": 1,
  "jobs": [
    {
      "id": "3f9a01bc",
      "dueAt": 1796117400000,
      "text": "Check the nightly build",
      "fired": false,
      "owner": "01a21a27-7c4f-7700-b9d6-5ed4a695d25a"
    }
  ]
}
```

Writes go through a temporary file and a rename, so a reader never sees a partial store. A lock file beside the store lets two pi sessions share it without delivering the same job twice. A store that exists but cannot be parsed is reported at session start instead of being treated as empty, because an empty store would drop every pending job without a word.

A write carries through every field the writer did not build. A job rebuilt from the four original keys therefore cannot erase the owner, the delivery record, or a field a later version adds.

Jobs armed before the split sit in `~/.pi/agent/schedules.json`. That file is still read at session start, so a job already armed there is not lost, and it is never written again. A job there that is still due, and that either no session owns or this session owns, moves into this session's store under its own id, and one log line names it. A job there that has already fired stays where it is, because its notification has been delivered.

The move happens once for the directory. A session starting beside one that already holds the job adopts nothing, so a legacy job that two sessions could see is delivered once, not once each.

## Delivery

When a job comes due, the extension sends a custom message through the same path the fleet's monitor extensions use: `{ deliverAs: "steer", triggerTurn: true }`. A busy session receives it at its next tool-call boundary, and an idle session starts a turn.

A session started with `--print`, `--mode json` or `--mode rpc` submits its own prompt at startup, so a run started from the extension races that prompt. Those sessions get a missed job queued for the run that is already coming, with `{ deliverAs: "nextTurn" }`, instead of a run of its own.

One timer is armed for the next job due, and it is re-armed after each delivery. The armed delay is capped at one minute, and every wake reads the clock again. A laptop that slept through a due time delivers the job when it wakes, however late, instead of never. The cap also stops a clock that jumped forward from waiting out the stale interval.

At session start the extension loads the store and delivers every job that came due after the previous clock stopped. Those jobs arrive in one message whose heading says how many notifications were missed, with each text and its due time listed. A job is marked fired only after the message has been handed to pi, so a failed delivery stays pending and is reported by the next session.

## Limits

There is no cron syntax and no repeating job. Schedule the next one when the first arrives.

There is no daemon. The clock runs in the pi process, and a session that has ended cannot be woken. A job that came due after the session ended is delivered when that session starts again: resume it, and its pending jobs are reported. A job that carries no owner predates ownership, so any session delivers it rather than leaving it stranded.

`schedule_list` shows the jobs in this session's store. A job whose session is never resumed stays pending in that session's file, visible in the list when the session is resumed, until it is removed. A job that records another session as its owner is refused, and the refusal goes to the log once, so a store shared on purpose is not silent about a job it will not deliver.

## Development

```bash
npm install
npm test
npm run typecheck
```

The tests inject a clock and advance it by hand, so the suite finishes in under a second and never sleeps. `PI_SCHEDULE_STORE` points the extension at another store file, which the tests use to stay off the real one.
